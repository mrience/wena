import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { mockClient } from "aws-sdk-client-mock";
import { getApiGatewayProxyEventMock, jestFailed, jestPassed } from "./utils";
import { existsSync, mkdtempSync, promises as fs } from "fs";
import * as os from "node:os";
import * as path from "node:path";
import Stream from "stream";

process.env.AWS_REGION = "eu-west-1";
process.env.TEST_PACKAGES_BUCKET = "test-packages-bucket";
process.env.NODE_MODULES_PACKAGES_BUCKET = "node-modules-packages-bucket";
process.env.EXECUTION_DIRECTORY = mkdtempSync(path.join(os.tmpdir(), "wena-frontend-handler-test-"));
const executionDirectory = process.env.EXECUTION_DIRECTORY as string;

function findTestDataDirectory(): string {
  const directory = [
    path.join(process.cwd(), "test", "data"),
    path.join(process.cwd(), "packages", "frontend-handler", "test", "data"),
    path.join(process.cwd(), "wena-framework", "packages", "frontend-handler", "test", "data"),
  ].find((candidate) => existsSync(candidate));

  if (!directory) {
    throw new Error(`Test data directory not found from ${process.cwd()}`);
  }

  return directory;
}

const testDataDirectory = findTestDataDirectory();

function readTestFixture(fileName: string): Promise<Buffer> {
  return fs.readFile(path.join(testDataDirectory, fileName));
}

let processFrontendLambda: typeof import("../src/frontend-processor").processFrontendLambda;

describe("Frontend Handler", () => {
  const s3Client = new S3Client({ region: process.env.AWS_REGION });
  const s3Mock = mockClient(s3Client);

  beforeAll(async () => {
    ({ processFrontendLambda } = await import("../src/frontend-processor"));
  });

  beforeEach(async () => {
    s3Mock.reset();
  });

  afterAll(async () => {
    await fs.rm(executionDirectory, { recursive: true, force: true });
  });

  it("should extract the execution packages recursively to execution directory", async () => {
    // Arrange
    const apiGatewayEventBody = {
      s3TestPackageKey: "test-package-key",
      s3NodeModulesPackageKey: "node-modules-package-key",
    };
    const testZipBuffer = await readTestFixture("test-package.zip");
    const modulesZipBuffer = await readTestFixture("node-modules.zip");

    s3Mock
      .on(GetObjectCommand)
      .callsFakeOnce(async () => ({
        Body: Stream.Readable.from([testZipBuffer]) as never,
      }))
      .callsFakeOnce(async () => ({
        Body: Stream.Readable.from([modulesZipBuffer]) as never,
      }));

    // Act
    await processFrontendLambda(getApiGatewayProxyEventMock(apiGatewayEventBody), s3Client);

    // Assert
    expect(await fs.readdir(executionDirectory)).toContain("test");
    expect(await fs.readdir(`${executionDirectory}/test`)).toContain("fixture.test.js");
    expect(await fs.readdir(executionDirectory)).toContain("package.json");
    expect(await fs.readdir(executionDirectory)).toContain("package-lock.json");

    expect(await fs.readdir(executionDirectory)).toContain("node_modules");
    expect(await fs.readdir(`${executionDirectory}/node_modules/jest/bin`)).toContain("jest.js");
    expect(await fs.readdir(`${executionDirectory}/node_modules/jest`)).toContain("package.json");
    expect(await fs.readdir(`${executionDirectory}/node_modules/.bin`)).toContain("jest");

    const jestBinaryStats = await fs.stat(path.join(executionDirectory, "node_modules", ".bin", "jest"));
    expect(jestBinaryStats.mode & 0o111).not.toBe(0);
  });

  it("should reject when fetching the test package from S3 fails", async () => {
    // Arrange
    const error = new Error("S3ServiceException");
    const apiGatewayEventBody = {
      s3TestPackageKey: "test-package-key",
      s3NodeModulesPackageKey: "node-modules-package-key",
    };

    s3Mock.on(GetObjectCommand).rejects(error);

    // Act and Assert
    await expect(
      processFrontendLambda(getApiGatewayProxyEventMock(apiGatewayEventBody), s3Client),
    ).rejects.toHaveProperty("message", `Failed to download execution package from S3 ${error}`);
  });

  it("should reject when fetching the node_modules package from S3 fails", async () => {
    // Arrange
    const error = new Error("S3ServiceException");
    const apiGatewayEventBody = {
      s3TestPackageKey: "test-package-key",
      s3NodeModulesPackageKey: "node-modules-package-key",
    };
    const testZipBuffer = await readTestFixture("test-package.zip");

    s3Mock
      .on(GetObjectCommand)
      .callsFakeOnce(async () => ({
        Body: Stream.Readable.from([testZipBuffer]) as never,
      }))
      .rejectsOnce(error);

    // Act and Assert
    await expect(
      processFrontendLambda(getApiGatewayProxyEventMock(apiGatewayEventBody), s3Client),
    ).rejects.toHaveProperty("message", `Failed to download execution package from S3 ${error}`);
  });

  it.each([null, undefined, ""])("should reject when S3 returns no response body", async (body) => {
    // Arrange
    const apiGatewayEventBody = {
      s3TestPackageKey: "test-package-key",
      s3NodeModulesPackageKey: "node-modules-package-key",
    };

    s3Mock.on(GetObjectCommand).resolves({ Body: body } as never);

    // Act and Assert
    await expect(
      processFrontendLambda(getApiGatewayProxyEventMock(apiGatewayEventBody), s3Client),
    ).rejects.toHaveProperty("message", `Failed to download execution package from S3 Error: No response body`);
  });

  it("should reject when the test package archive is empty", async () => {
    // Arrange
    const apiGatewayEventBody = {
      s3TestPackageKey: "test-package-key",
      s3NodeModulesPackageKey: "node-modules-package-key",
    };
    const emptyZipBuffer = await readTestFixture("empty-package.zip");

    s3Mock.on(GetObjectCommand).resolves({ Body: Stream.Readable.from([emptyZipBuffer]) } as never);

    // Act and Assert
    await expect(
      processFrontendLambda(getApiGatewayProxyEventMock(apiGatewayEventBody), s3Client),
    ).rejects.toHaveProperty("message", "Package archive contains no files");
  });

  it("should reject when the test package archive is corrupt", async () => {
    // Arrange
    const apiGatewayEventBody = {
      s3TestPackageKey: "test-package-key",
      s3NodeModulesPackageKey: "node-modules-package-key",
    };
    const corruptZipBuffer = Buffer.from("this is not a zip archive");

    s3Mock.on(GetObjectCommand).resolves({ Body: Stream.Readable.from([corruptZipBuffer]) } as never);

    // Act and Assert
    await expect(processFrontendLambda(getApiGatewayProxyEventMock(apiGatewayEventBody), s3Client)).rejects.toThrow(
      "Failed to unzip execution package",
    );
  });

  it("should reject when the node_modules package archive is empty", async () => {
    // Arrange
    const apiGatewayEventBody = {
      s3TestPackageKey: "test-package-key",
      s3NodeModulesPackageKey: "node-modules-package-key",
    };
    const testZipBuffer = await readTestFixture("test-package.zip");
    const emptyNodeModulesZipBuffer = await readTestFixture("empty-package.zip");

    s3Mock
      .on(GetObjectCommand)
      .resolvesOnce({ Body: Stream.Readable.from([testZipBuffer]) } as never)
      .resolvesOnce({ Body: Stream.Readable.from([emptyNodeModulesZipBuffer]) } as never);

    // Act and Assert
    await expect(
      processFrontendLambda(getApiGatewayProxyEventMock(apiGatewayEventBody), s3Client),
    ).rejects.toHaveProperty("message", "Package archive contains no files");
  });

  it("should reject when s3TestPackageKey is missing from the event body", () => {
    // Arrange
    const apiGatewayEventBody = { s3NodeModulesPackageKey: "node-modules-package-key" };

    // Act and Assert
    return expect(
      processFrontendLambda(getApiGatewayProxyEventMock(apiGatewayEventBody), s3Client),
    ).rejects.toHaveProperty(
      "message",
      "Failed to download execution package from S3 Error: Invalid S3 key, got: undefined",
    );
  });

  it("should reject when s3NodeModulesPackageKey is missing from the event body", async () => {
    // Arrange
    const apiGatewayEventBody = { s3TestPackageKey: "test-package-key" };
    const testZipBuffer = await readTestFixture("test-package.zip");
    s3Mock.on(GetObjectCommand).resolvesOnce({ Body: Stream.Readable.from([testZipBuffer]) } as never);

    // Act and Assert
    return expect(
      processFrontendLambda(getApiGatewayProxyEventMock(apiGatewayEventBody), s3Client),
    ).rejects.toHaveProperty(
      "message",
      "Failed to download execution package from S3 Error: Invalid S3 key, got: undefined",
    );
  });

  it("should return 400 when the event body is not valid JSON", async () => {
    // Arrange
    const event = {
      ...getApiGatewayProxyEventMock({}),
      body: "{",
    };

    // Act
    const result = await processFrontendLambda(event, s3Client);

    // Assert
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body)).toEqual({ error: "Invalid request body" });
  });

  it("should return a passing test result when Jest exits with code 0", async () => {
    // Arrange
    await fs.mkdir("/tmp", { recursive: true });
    const apiGatewayEventBody = {
      s3TestPackageKey: "test-package-key",
      s3NodeModulesPackageKey: "node-modules-package-key",
    };
    const event = getApiGatewayProxyEventMock(apiGatewayEventBody);
    const testZipBuffer = await readTestFixture("test-package.zip");
    const nodeModulesZipBuffer = await readTestFixture("node-modules.zip");
    s3Mock
      .on(GetObjectCommand)
      .resolvesOnce({ Body: Stream.Readable.from([testZipBuffer]) } as never)
      .resolvesOnce({ Body: Stream.Readable.from([nodeModulesZipBuffer]) } as never);

    // Act
    const result = await processFrontendLambda(event, s3Client);
    const body = JSON.parse(result.body);

    // Assert
    expect(result.statusCode).toBe(200);
    expect(body).toEqual(expect.objectContaining(jestPassed));
  });

  it("should return a failing test result when Jest exits with code 1", async () => {
    // Arrange
    const apiGatewayEventBody = {
      s3TestPackageKey: "test-package-key",
      s3NodeModulesPackageKey: "node-modules-package-key",
    };
    const event = getApiGatewayProxyEventMock(apiGatewayEventBody);
    const testZipBuffer = await readTestFixture("failing-test-package.zip");
    const nodeModulesZipBuffer = await readTestFixture("node-modules.zip");
    s3Mock
      .on(GetObjectCommand)
      .resolvesOnce({ Body: Stream.Readable.from([testZipBuffer]) } as never)
      .resolvesOnce({ Body: Stream.Readable.from([nodeModulesZipBuffer]) } as never);

    // Act
    const result = await processFrontendLambda(event, s3Client);
    const body = JSON.parse(result.body);

    // Assert
    expect(body).toEqual(expect.objectContaining(jestFailed));
  });

  it("should download packages through the provided S3 client", async () => {
    // Arrange
    await fs.mkdir("/tmp", { recursive: true });
    const apiGatewayEventBody = {
      s3TestPackageKey: "test-package-key",
      s3NodeModulesPackageKey: "node-modules-package-key",
    };
    const event = getApiGatewayProxyEventMock(apiGatewayEventBody);
    const testZipBuffer = await readTestFixture("test-package.zip");
    const nodeModulesZipBuffer = await readTestFixture("node-modules.zip");
    s3Mock
      .on(GetObjectCommand)
      .resolvesOnce({ Body: Stream.Readable.from([testZipBuffer]) } as never)
      .resolvesOnce({ Body: Stream.Readable.from([nodeModulesZipBuffer]) } as never);

    // Act
    await processFrontendLambda(event, s3Client);

    // Assert
    expect(s3Mock.calls()).toHaveLength(2);
    expect(s3Mock.calls()[0].args[0].input).toEqual({
      Bucket: process.env.TEST_PACKAGES_BUCKET,
      Key: "test-package-key",
    });
    expect(s3Mock.calls()[1].args[0].input).toEqual({
      Bucket: process.env.NODE_MODULES_PACKAGES_BUCKET,
      Key: "node-modules-package-key",
    });
  });

  it("should clear previous /tmp/run contents before extracting packages", async () => {
    const apiGatewayEventBody = {
      s3TestPackageKey: "test-package-key",
      s3NodeModulesPackageKey: "node-modules-package-key",
    };
    const event = getApiGatewayProxyEventMock(apiGatewayEventBody);
    const testZipBuffer = await readTestFixture("test-package.zip");
    const nodeModulesZipBuffer = await readTestFixture("node-modules.zip");
    s3Mock
      .on(GetObjectCommand)
      .resolvesOnce({ Body: Stream.Readable.from([testZipBuffer]) } as never)
      .resolvesOnce({ Body: Stream.Readable.from([nodeModulesZipBuffer]) } as never);

    await fs.mkdir(executionDirectory, { recursive: true });
    await fs.writeFile(`${executionDirectory}/leftover.txt`, "This is a leftover file.");

    // Act
    await processFrontendLambda(event, s3Client);

    // Assert
    const files = await fs.readdir(executionDirectory);
    expect(files).not.toContain("leftover.txt");
  });
});
