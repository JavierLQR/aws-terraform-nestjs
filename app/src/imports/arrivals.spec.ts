import type { S3Event } from 'aws-lambda';

import { fileArrived, importIdFromKey } from './arrivals';

const mockMarkUploaded = jest.fn<Promise<boolean>, [string]>();
jest.mock('./imports.store', () => ({
  importsStore: { markUploaded: (id: string) => mockMarkUploaded(id) },
}));
jest.mock('../log', () => ({ log: () => undefined }));

/** El aviso de S3 de esos archivos, con lo que mira la Lambda: la clave de cada uno. */
const s3Event = (...keys: string[]) =>
  ({ Records: keys.map((key) => ({ s3: { object: { key } } })) }) as S3Event;

describe('importIdFromKey', () => {
  it('saca el id de un archivo de uploads/', () => {
    expect(importIdFromKey('uploads/abc.csv')).toBe('abc');
  });

  it.each([
    'reports/abc.json',
    'uploads/abc.txt',
    'uploads/.csv',
    'uploads/a/b.csv',
  ])('ignora %s', (key) => {
    expect(importIdFromKey(key)).toBeUndefined();
  });

  it('decodifica la clave, que S3 manda codificada como en una URL', () => {
    expect(importIdFromKey('uploads/a%2Bb.csv')).toBe('a+b');
  });
});

describe('fileArrived', () => {
  afterEach(() => mockMarkUploaded.mockReset());

  it('pone en marcha el import de cada archivo de uploads/ y no toca los demás', async () => {
    mockMarkUploaded.mockResolvedValue(true);

    await fileArrived(s3Event('uploads/abc.csv', 'reports/abc.json'));

    expect(mockMarkUploaded.mock.calls).toEqual([['abc']]);
  });

  it('lanza el error si DynamoDB falla, para que S3 reintente el aviso', async () => {
    mockMarkUploaded.mockRejectedValue(new Error('DynamoDB no responde'));

    await expect(fileArrived(s3Event('uploads/abc.csv'))).rejects.toThrow(
      'DynamoDB no responde',
    );
  });
});
