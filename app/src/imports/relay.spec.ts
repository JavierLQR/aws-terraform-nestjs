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

/** Un cambio de un import tal como lo entrega el stream: el después y el antes. */
function change(
  eventName: DynamoDBRecord['eventName'],
  id: string,
  after: Image,
  before?: Image,
): DynamoDBRecord {
  const asImport = (image?: Image): Image =>
    image && { entity: { S: 'Import' }, id: { S: id }, ...image };
  return {
    eventName,
    dynamodb: {
      Keys: { PK: { S: `IMPORT#${id}` }, SK: { S: 'META' } },
      NewImage: asImport(after),
      OldImage: asImport(before),
    },
  };
}

/** Una fila rechazada nueva: vive en la misma tabla, así que el stream también la ve. */
const rejectedRow = (id: string): DynamoDBRecord => ({
  eventName: 'INSERT',
  dynamodb: {
    Keys: { PK: { S: `IMPORT#${id}` }, SK: { S: 'REJECTED#000003' } },
    NewImage: {
      entity: { S: 'RejectedRow' },
      line: { N: '3' },
      raw: { S: 'A-002,Mouse,abc' },
      reason: { S: 'precio inválido' },
    },
  },
});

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

  it('encola el import que pasa de AWAITING_UPLOAD a PENDING: su archivo acaba de llegar a S3', async () => {
    mockSend.mockResolvedValue({});

    await relay(
      streamEvent(
        change('MODIFY', 'abc', status('PENDING'), status('AWAITING_UPLOAD')),
      ),
    );

    expect(mockSend.mock.calls[0][0].input).toEqual({
      QueueUrl: 'http://cola-de-prueba',
      MessageBody: JSON.stringify({ importId: 'abc' }),
    });
  });

  it('no encola un import que nace esperando su archivo', async () => {
    await relay(
      streamEvent(change('INSERT', 'abc', status('AWAITING_UPLOAD'))),
    );

    expect(mockSend).not.toHaveBeenCalled();
    expect(mockPublish).not.toHaveBeenCalled();
  });

  it('publica ImportCompleted cuando un import pasa a DONE, con sus conteos', async () => {
    const done = {
      ...status('DONE'),
      total: { N: '3' },
      imported: { N: '1' },
      rejected: { N: '2' },
      clientId: { S: 'acme' }, // el dueño: a su webhook irá el aviso
    };

    await relay(
      streamEvent(change('MODIFY', 'abc', done, status('PROCESSING'))),
    );

    expect(mockPublish).toHaveBeenCalledWith({
      type: 'ImportCompleted',
      importId: 'abc',
      clientId: 'acme',
      total: 3,
      imported: 1,
      rejected: 2,
    });
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('publica ImportFailed cuando un import pasa a FAILED, con el motivo (sin dueño, sin clientId)', async () => {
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
        rejectedRow('abc'), // una fila rechazada no es un import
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
