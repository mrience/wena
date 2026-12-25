import type { APIGatewayProxyEvent } from "aws-lambda";

export const getApiGatewayProxyEventMock = (body: Record<string, string>): APIGatewayProxyEvent => ({
  body: JSON.stringify(body),
  headers: {},
  multiValueHeaders: {},
  httpMethod: "POST",
  isBase64Encoded: false,
  path: "/frontend",
  pathParameters: null,
  queryStringParameters: null,
  multiValueQueryStringParameters: null,
  stageVariables: null,
  requestContext: {
    accountId: "123456789012",
    apiId: "test-api",
    authorizer: {},
    protocol: "HTTP/1.1",
    httpMethod: "POST",
    identity: {
      accessKey: null,
      accountId: null,
      apiKey: null,
      apiKeyId: null,
      caller: null,
      clientCert: null,
      cognitoAuthenticationProvider: null,
      cognitoAuthenticationType: null,
      cognitoIdentityId: null,
      cognitoIdentityPoolId: null,
      principalOrgId: null,
      sourceIp: "127.0.0.1",
      user: null,
      userAgent: "jest",
      userArn: null,
    },
    path: "/prod/frontend",
    stage: "prod",
    requestId: "test-request-id",
    requestTime: "23/Oct/2026:00:00:00 +0000",
    requestTimeEpoch: 1792713600000,
    resourceId: "test-resource",
    resourcePath: "/frontend",
  },
  resource: "/frontend",
});

export const jestPassed = { testsPassed: true, exitCode: 0 };

export const jestFailed = { testsPassed: false, exitCode: 1 };
