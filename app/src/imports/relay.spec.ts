import { SendMessageCommand } from '@aws-sdk/client-sqs';
import type { DynamoDBRecord, DynamoDBStreamEvent } from 'aws-lambda';

import { relay } from './relay';

const mockSend = jest.fn<Promise<unknown>, [SendMessageCommand]>();
jest.mock('../aws', () => ({
  QUEUE_URL: 'http://cola-de-prueba',
  sqs: { send: (command: SendMessageCommand) => mockSend(command) },
}));
jest.mock('../log', () => ({ log: () => undefined }));

/** Un cambio de la tabla imports tal como lo entrega el stream (solo lo que usa el relay). */
function change(
  eventName: DynamoDBRecord['eventName'],
  id: string,
  status: string,
): DynamoDBRecord {
  return {
    eventName,
    dynamodb: {
      Keys: { id: { S: id } },
      NewImage: { id: { S: id }, status: { S: status } },
    },
  };
}

const streamEvent = (...records: DynamoDBRecord[]): DynamoDBStreamEvent => ({
  Records: records,
});

describe('relay', () => {
  afterEach(() => mockSend.mockReset());

  it('encola cada import nuevo en PENDING, con el mismo mensaje que mandaba la API', async () => {
    mockSend.mockResolvedValue({});

    await relay(streamEvent(change('INSERT', 'abc', 'PENDING')));

    const [command] = mockSend.mock.calls[0];
    expect(command).toBeInstanceOf(SendMessageCommand);
    expect(command.input).toEqual({
      QueueUrl: 'http://cola-de-prueba',
      MessageBody: JSON.stringify({ importId: 'abc' }),
    });
  });

  it('ignora los cambios de estado y los imports que no nacen en PENDING', async () => {
    await relay(
      streamEvent(
        change('MODIFY', 'abc', 'PROCESSING'), // el worker lo tomó: volver a encolarlo sería un bucle
        change('MODIFY', 'abc', 'DONE'),
        change('INSERT', 'xyz', 'PROCESSING'), // un import "ya tomado", como los de los tests
      ),
    );

    expect(mockSend).not.toHaveBeenCalled();
  });

  it('lanza el error si no puede encolar, para que AWS reintente el lote', async () => {
    mockSend.mockRejectedValue(new Error('SQS caído'));

    await expect(
      relay(streamEvent(change('INSERT', 'abc', 'PENDING'))),
    ).rejects.toThrow('SQS caído');
  });
});
