import { SendMessageCommand } from '@aws-sdk/client-sqs';
import type { DynamoDBRecord, DynamoDBStreamEvent } from 'aws-lambda';

import type { ImportEvent } from './events';
import { relay } from './relay';

const mockSend = jest.fn<Promise<unknown>, [SendMessageCommand]>();
const mockPublish = jest.fn<Promise<void>, [ImportEvent]>();
jest.mock('../aws', () => ({
  QUEUE_URL: 'http://cola-de-prueba',
  sqs: { send: (command: SendMessageCommand) => mockSend(command) },
}));
jest.mock('./events', () => ({
  publishImportEvent: (event: ImportEvent) => mockPublish(event),
}));
jest.mock('../log', () => ({ log: () => undefined }));

type Image = NonNullable<DynamoDBRecord['dynamodb']>['NewImage'];
const status = (value: string): Image => ({ status: { S: value } });

/** Un cambio de la tabla imports tal como lo entrega el stream: el después y el antes. */
function change(
  eventName: DynamoDBRecord['eventName'],
  id: string,
  after: Image,
  before?: Image,
): DynamoDBRecord {
  return {
    eventName,
    dynamodb: {
      Keys: { id: { S: id } },
      NewImage: { id: { S: id }, ...after },
      OldImage: before,
    },
  };
}

const streamEvent = (...records: DynamoDBRecord[]): DynamoDBStreamEvent => ({
  Records: records,
});

describe('relay', () => {
  afterEach(() => {
    mockSend.mockReset();
    mockPublish.mockReset();
  });

  it('encola cada import nuevo en PENDING, con el mismo mensaje que mandaba la API', async () => {
    mockSend.mockResolvedValue({});

    await relay(streamEvent(change('INSERT', 'abc', status('PENDING'))));

    const [command] = mockSend.mock.calls[0];
    expect(command).toBeInstanceOf(SendMessageCommand);
    expect(command.input).toEqual({
      QueueUrl: 'http://cola-de-prueba',
      MessageBody: JSON.stringify({ importId: 'abc' }),
    });
  });

  it('publica ImportCompleted cuando un import pasa a DONE, con sus conteos', async () => {
    const done = {
      ...status('DONE'),
      total: { N: '3' },
      imported: { N: '1' },
      rejected: { N: '2' },
    };

    await relay(
      streamEvent(change('MODIFY', 'abc', done, status('PROCESSING'))),
    );

    expect(mockPublish).toHaveBeenCalledWith({
      type: 'ImportCompleted',
      importId: 'abc',
      total: 3,
      imported: 1,
      rejected: 2,
    });
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('publica ImportFailed cuando un import pasa a FAILED, con el motivo', async () => {
    const failed = { ...status('FAILED'), error: { S: 'no es un CSV' } };

    await relay(
      streamEvent(change('MODIFY', 'abc', failed, status('PROCESSING'))),
    );

    expect(mockPublish).toHaveBeenCalledWith({
      type: 'ImportFailed',
      importId: 'abc',
      reason: 'no es un CSV',
    });
  });

  it('no avisa de nada en los demás cambios', async () => {
    await relay(
      streamEvent(
        change('MODIFY', 'abc', status('PROCESSING'), status('PENDING')), // el worker lo tomó
        change('INSERT', 'xyz', status('PROCESSING')), // un import "ya tomado", como los de los tests
        change('MODIFY', 'xyz', status('DONE'), status('DONE')), // ya había terminado antes
      ),
    );

    expect(mockSend).not.toHaveBeenCalled();
    expect(mockPublish).not.toHaveBeenCalled();
  });

  it('lanza el error si no puede encolar, para que AWS reintente el lote', async () => {
    mockSend.mockRejectedValue(new Error('SQS caído'));

    await expect(
      relay(streamEvent(change('INSERT', 'abc', status('PENDING')))),
    ).rejects.toThrow('SQS caído');
  });

  it('lanza el error si no puede publicar el evento, para que AWS reintente el lote', async () => {
    mockPublish.mockRejectedValue(new Error('EventBridge caído'));
    const done = {
      ...status('DONE'),
      total: { N: '1' },
      imported: { N: '1' },
      rejected: { N: '0' },
    };

    await expect(
      relay(streamEvent(change('MODIFY', 'abc', done, status('PROCESSING')))),
    ).rejects.toThrow('EventBridge caído');
  });
});
