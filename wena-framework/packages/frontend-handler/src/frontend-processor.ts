import { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { NodeJsClient } from "@smithy/types";
import JSZip from "jszip";
import { execa } from "execa";
import * as fs from "node:fs/promises";
import * as path from "node:path";

interface FrontendAPIEventBody {
  s3TestPackageKey: string;
  s3NodeModulesPackageKey: string;
}

const TEST_PACKAGES_BUCKET = process.env.TEST_PACKAGES_BUCKET!;
const NODE_MODULES_PACKAGES_BUCKET = process.env.NODE_MODULES_PACKAGES_BUCKET!;
// for lambda it should be set to 'tmp/run' or similar temporary directory
const EXECUTION_DIRECTORY = process.env.EXECUTION_DIRECTORY!;
const TEST_RUN_TIMEOUT_MS = 10 * 60 * 1000;

// jest exits with 1 when tests ran but some failed, which is still a successful execution
const JEST_TESTS_PASSED = 0;
const JEST_TESTS_FAILED = 1;
const ENOENT_CODE = "ENOENT";

type S3Location = {
  Bucket: string;
  Key: string;
};

export type TestRunResult = {
  testsPassed: boolean;
  exitCode: number;
  output: string;
};

export const processFrontendLambda = async (
  event: APIGatewayProxyEvent,
  s3Client: NodeJsClient<S3Client>,
): Promise<APIGatewayProxyResult> => {
  let eventBody: FrontendAPIEventBody;

  try {
    eventBody = JSON.parse(event.body as string) as FrontendAPIEventBody;
  } catch (error) {
    console.error("Invalid request body", error);
    return {
      statusCode: 400,
      body: JSON.stringify({ error: "Invalid request body" }),
    };
  }

  const testPackageS3Location = { Bucket: TEST_PACKAGES_BUCKET, Key: eventBody.s3TestPackageKey };
  const nodeModulesPackageS3Location = { Bucket: NODE_MODULES_PACKAGES_BUCKET, Key: eventBody.s3NodeModulesPackageKey };

  // the Lambda container is reused, so leftovers from a previous invocation must not leak into this run
  await cleanExecutionDirectory(EXECUTION_DIRECTORY);

  await downloadExecutionPackage(testPackageS3Location, s3Client);
  await downloadExecutionPackage(nodeModulesPackageS3Location, s3Client);

  const testRun = await runTests();

  return {
    statusCode: 200,
    body: JSON.stringify(testRun),
  };
};

async function cleanExecutionDirectory(directory: string): Promise<void> {
  await fs.mkdir(directory, { recursive: true });
  const entries = await fs.readdir(directory);

  for (const entry of entries) {
    await fs.rm(path.join(directory, entry), { recursive: true, force: true });
  }

  await fs.mkdir(directory, { recursive: true });
}

async function runTests(): Promise<TestRunResult> {
  // Jest is resolved from the extracted node_modules, not from the Lambda image
  const result = await execa("jest", [], {
    cwd: EXECUTION_DIRECTORY,
    preferLocal: true,
    reject: false,
    timeout: TEST_RUN_TIMEOUT_MS,
    all: true,
  });

  if (result.code === ENOENT_CODE) {
    throw new Error(
      `Attempt to execute Jest failed with error ${result.code}. 
      Please verify if you run it in the correct directory.`,
    );
  }

  if (result.exitCode !== JEST_TESTS_PASSED && result.exitCode !== JEST_TESTS_FAILED) {
    throw new Error(`Jest did not run (exit code ${result.exitCode}): ${result.shortMessage ?? result.all}`);
  }

  return {
    testsPassed: result.exitCode === JEST_TESTS_PASSED,
    exitCode: result.exitCode,
    output: String(result.all ?? ""),
  };
}

function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    stream.on("data", (chunk) => chunks.push(chunk));
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });
}

async function downloadExecutionPackage(location: S3Location, s3Client: NodeJsClient<S3Client>): Promise<void> {
  const getObjectCommand = new GetObjectCommand({
    Bucket: location.Bucket,
    Key: location.Key,
  });
  let zippedPackageStream: NodeJS.ReadableStream;

  try {
    if (!location.Bucket) {
      throw new Error(`Invalid S3 bucket, got: ${location.Bucket}`);
    }
    if (!location.Key) {
      throw new Error(`Invalid S3 key, got: ${location.Key}`);
    }
    zippedPackageStream = (await s3Client.send(getObjectCommand)).Body as NodeJS.ReadableStream;
    if (!zippedPackageStream) {
      throw new Error(`No response body`);
    }
  } catch (error) {
    throw new Error(`Failed to download execution package from S3 ${error}`);
  }

  const zippedPackageBuffer = await streamToBuffer(zippedPackageStream);

  const jszip = new JSZip();
  let zippedPackage: JSZip;
  try {
    zippedPackage = await jszip.loadAsync(zippedPackageBuffer);
  } catch (error) {
    throw new Error(`Failed to unzip execution package: ${error}`);
  }

  if (!Object.values(zippedPackage.files).some((entry) => !entry.dir)) {
    throw new Error("Package archive contains no files");
  }

  await extractPackage(zippedPackage, EXECUTION_DIRECTORY);
}

async function extractPackage(zippedPackage: JSZip, targetDirectory: string): Promise<void> {
  const resolvedTargetDirectory = path.resolve(targetDirectory);

  for (const [entryPath, entry] of Object.entries(zippedPackage.files)) {
    const destinationPath = path.resolve(resolvedTargetDirectory, entryPath);
    const relativePath = path.relative(resolvedTargetDirectory, destinationPath);

    // defence in depth: jszip >=3.8 already sanitizes ".." in entry names (zip slip)
    if (
      !relativePath ||
      relativePath === ".." ||
      relativePath.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relativePath)
    ) {
      throw new Error(`Package entry "${entryPath}" resolves outside of ${resolvedTargetDirectory}`);
    }

    const unixPermissions =
      typeof entry.unixPermissions === "string" ? Number.parseInt(entry.unixPermissions, 8) : entry.unixPermissions;
    const defaultMode = entry.dir ? 0o755 : 0o644;
    const mode =
      typeof unixPermissions === "number" && !Number.isNaN(unixPermissions) && unixPermissions > 0
        ? unixPermissions & 0o777
        : defaultMode;

    if (entry.dir) {
      await fs.mkdir(destinationPath, { recursive: true, mode });
      continue;
    }

    await fs.mkdir(path.dirname(destinationPath), { recursive: true });
    await fs.writeFile(destinationPath, await entry.async("nodebuffer"), { mode });
  }
}
