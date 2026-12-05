import { PutEventsCommand } from '@aws-sdk/client-eventbridge';

import { publishImportEvent } from './events';

const mockSend = jest.fn<Promise<unknown>, [PutEventsCommand]>();
jest.mock('../aws', () => ({
  EVENT_BUS: 'imports-test',
  events: { send: (command: PutEventsCommand) => mockSend(command) },
}));

describe('publishImportEvent', () => {
  afterEach(() => mockSend.mockReset());

  it('publica en el bus, con el tipo como detail-type y el resto como detail', async () => {
    mockSend.mockResolvedValue({
      FailedEntryCount: 0,
      Entries: [{ EventId: '1' }],
    });

    await publishImportEvent({
      type: 'ImportCompleted',
      importId: 'abc',
      total: 3,
      imported: 1,
      rejected: 2,
    });

    const [command] = mockSend.mock.calls[0];
    expect(command).toBeInstanceOf(PutEventsCommand);
    expect(command.input.Entries).toEqual([
      {
        EventBusName: 'imports-test',
        Source: 'csv-imports',
        DetailType: 'ImportCompleted',
        Detail: JSON.stringify({
          importId: 'abc',
          total: 3,
          imported: 1,
          rejected: 2,
        }),
      },
    ]);
  });

  it('lanza un error si EventBridge rechaza el evento, aunque la llamada responda bien', async () => {
    mockSend.mockResolvedValue({
      FailedEntryCount: 1,
      Entries: [{ ErrorCode: 'InternalFailure', ErrorMessage: 'sin espacio' }],
    });

    await expect(
      publishImportEvent({
        type: 'ImportFailed',
        importId: 'abc',
        reason: 'x',
      }),
    ).rejects.toThrow(/ImportFailed.*sin espacio/);
  });
});
