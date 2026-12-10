// El autorizador desplegado en LocalStack, invocado directamente. El LocalStack de este proyecto
// no lo ejecuta en la puerta de API Gateway, así que aquí se le pregunta como lo haría API
// Gateway: "esta clave, ¿pasa?".
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import type { APIGatewayAuthorizerResult } from 'aws-lambda';

import { cleanup, givenApiClient } from './helpers';

const lambda = new LambdaClient({ endpoint: process.env.AWS_ENDPOINT_URL });

/** Lo que haría API Gateway: llamar al autorizador con la clave que trae la petición. */
async function askAuthorizer(key: string): Promise<APIGatewayAuthorizerResult> {
  const { Payload } = await lambda.send(
    new InvokeCommand({
      FunctionName: process.env.AUTHORIZER_FUNCTION,
      Payload: JSON.stringify({
        type: 'TOKEN',
        authorizationToken: key,
        methodArn:
          'arn:aws:execute-api:us-east-1:000000000000:abc123/dev/POST/imports',
      }),
    }),
  );
  return JSON.parse(
    Buffer.from(Payload ?? []).toString(),
  ) as APIGatewayAuthorizerResult;
}

afterAll(cleanup);

describe('autorizador Lambda (contra LocalStack)', () => {
  it('una clave conocida pasa, con su cliente', async () => {
    const key = await givenApiClient('acme');

    const result = await askAuthorizer(key);

    expect(result.policyDocument.Statement[0]).toMatchObject({
      Effect: 'Allow',
    });
    expect(result.context).toEqual({ clientId: 'acme' });
  });

  it('una clave desconocida no pasa', async () => {
    const result = await askAuthorizer(
      'cli_no-existe-00000000000000000000000000000000000',
    );

    expect(result.policyDocument.Statement[0]).toMatchObject({
      Effect: 'Deny',
    });
  });
});
