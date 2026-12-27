import { S3Client } from "@aws-sdk/client-s3";
import { APIGatewayProxyEvent, APIGatewayProxyResult, Handler } from "aws-lambda";
import { NodeJsClient } from "@smithy/types";
import { processFrontendLambda } from "./frontend-processor";

const s3Client = new S3Client({ region: process.env.AWS_REGION }) as NodeJsClient<S3Client>;

export const handler: Handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  return await processFrontendLambda(event, s3Client);
};
