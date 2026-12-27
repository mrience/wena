import { jest } from "@jest/globals";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { mockClient } from "aws-sdk-client-mock";
import JSZip from "jszip";
import { mkdtempSync, promises as fs } from "node:fs";
import * as os from "node:os";
import path from "node:path";
import Stream from "stream";
import { getApiGatewayProxyEventMock } from "./utils";

const mockExeca = jest.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>();
jest.unstable_mockModule("execa", () => ({ execa: mockExeca }));

process.env.AWS_REGION = "eu-west-1";
process.env.TEST_PACKAGES_BUCKET = "test-packages-bucket";
process.env.NODE_MODULES_PACKAGES_BUCKET = "node-modules-packages-bucket";
process.env.EXECUTION_DIRECTORY = mkdtempSync(path.join(os.tmpdir(), "wena-frontend-handler-runner-"));

const executionDirectory = process.env.EXECUTION_DIRECTORY as string;
let processFrontendLambda: typeof import("../src/frontend-processor").processFrontendLambda;
const apiGatewayEventBody = {
  s3TestPackageKey: "test-package-key",
  s3NodeModulesPackageKey: "node-modules-package-key",
};

async function createZipBuffer(files: Record<string, string>): Promise<Buffer> {
  const zip = new JSZip();
  for (const [entryPath, content] of Object.entries(files)) {
    zip.file(entryPath, content);
  }
  return zip.generateAsync({ type: "nodebuffer" });
}

describe("Frontend Handler - Jest runner", () => {
  const s3Client = new S3Client({ region: process.env.AWS_REGION });
  const s3Mock = mockClient(s3Client);
  let testPackageZip: Buffer;
  let nodeModulesZip: Buffer;

  beforeAll(async () => {
    ({ processFrontendLambda } = await import("../src/frontend-processor"));
    testPackageZip = await createZipBuffer({ "package.json": "{}" });
    nodeModulesZip = await createZipBuffer({ "node_modules/placeholder.js": "" });
  });

  beforeEach(() => {
    s3Mock.reset();
    mockExeca.mockReset();
    s3Mock
      .on(GetObjectCommand)
      .resolvesOnce({ Body: Stream.Readable.from([testPackageZip]) } as never)
      .resolvesOnce({ Body: Stream.Readable.from([nodeModulesZip]) } as never);
  });

  afterAll(async () => {
    await fs.rm(executionDirectory, { recursive: true, force: true });
  });

  it("should reject when Jest exceeds the execution timeout", async () => {
    // Arrange
    mockExeca.mockResolvedValue({
      code: undefined,
      exitCode: undefined,
      timedOut: true,
      shortMessage: "Command timed out after 600000ms",
      all: "",
    });

    // Act and Assert
    await expect(processFrontendLambda(getApiGatewayProxyEventMock(apiGatewayEventBody), s3Client)).rejects.toThrow(
      "Jest did not run (exit code undefined): Command timed out after 600000ms",
    );
    expect(mockExeca).toHaveBeenCalledWith(
      "jest",
      [],
      expect.objectContaining({
        cwd: executionDirectory,
        preferLocal: true,
        reject: false,
        timeout: 10 * 60 * 1000,
        all: true,
      }),
    );
  });

  it("should reject when Jest exits with an unexpected exit code", async () => {
    // Arrange
    mockExeca.mockResolvedValue({
      code: 2,
      exitCode: 2,
      shortMessage: "Command failed with exit code 2",
      all: "Jest failed to start",
    });

    // Act and Assert
    await expect(processFrontendLambda(getApiGatewayProxyEventMock(apiGatewayEventBody), s3Client)).rejects.toThrow(
      "Jest did not run (exit code 2): Command failed with exit code 2",
    );
  });

  it("should reject when the Jest executable cannot be found", async () => {
    // Arrange
    mockExeca.mockResolvedValue({
      code: "ENOENT",
      exitCode: undefined,
      shortMessage: "spawn jest ENOENT",
      all: "",
    });

    // Act and Assert
    await expect(processFrontendLambda(getApiGatewayProxyEventMock(apiGatewayEventBody), s3Client)).rejects.toThrow(
      "Attempt to execute Jest failed with error ENOENT",
    );
  });

  it("should reject archive entries with traversal paths", async () => {
    // Arrange
    const sentinelName = "wena-zip-slip-sentinel.txt";
    const outsidePath = path.resolve(executionDirectory, "..", sentinelName);
    await fs.rm(outsidePath, { force: true });

    const maliciousTestPackageZip = await createZipBuffer({
      package: "malicious",
      [`../${sentinelName}`]: "escaped",
    });
    s3Mock.reset();
    s3Mock
      .on(GetObjectCommand)
      .resolvesOnce({ Body: Stream.Readable.from([maliciousTestPackageZip]) } as never)
      .resolvesOnce({ Body: Stream.Readable.from([nodeModulesZip]) } as never);
    mockExeca.mockResolvedValue({ exitCode: 0, all: "" });

    try {
      // Act and Assert
      await expect(processFrontendLambda(getApiGatewayProxyEventMock(apiGatewayEventBody), s3Client)).rejects.toThrow(
        /resolves outside of/,
      );
      await expect(fs.access(outsidePath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await fs.rm(outsidePath, { force: true });
    }
  });

  it("should reject archive entries with absolute paths", async () => {
    // Arrange
    const sentinelName = "wena-zip-slip-absolute-sentinel.txt";
    const outsidePath = path.join(path.dirname(executionDirectory), sentinelName);
    await fs.rm(outsidePath, { force: true });

    const maliciousTestPackageZip = await createZipBuffer({
      package: "malicious",
      [outsidePath]: "escaped",
    });
    s3Mock.reset();
    s3Mock
      .on(GetObjectCommand)
      .resolvesOnce({ Body: Stream.Readable.from([maliciousTestPackageZip]) } as never)
      .resolvesOnce({ Body: Stream.Readable.from([nodeModulesZip]) } as never);

    try {
      // Act and Assert
      await expect(processFrontendLambda(getApiGatewayProxyEventMock(apiGatewayEventBody), s3Client)).rejects.toThrow(
        /resolves outside of/,
      );
      await expect(fs.access(outsidePath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await fs.rm(outsidePath, { force: true });
    }
  });

  it("should reject when the test package archive contains only directories", async () => {
    // Arrange
    const zip = new JSZip();
    zip.folder("only-directory");
    const emptyDirectoryZip = await zip.generateAsync({ type: "nodebuffer" });
    s3Mock.reset();
    s3Mock
      .on(GetObjectCommand)
      .resolvesOnce({ Body: Stream.Readable.from([emptyDirectoryZip]) } as never)
      .resolvesOnce({ Body: Stream.Readable.from([nodeModulesZip]) } as never);

    // Act and Assert
    await expect(processFrontendLambda(getApiGatewayProxyEventMock(apiGatewayEventBody), s3Client)).rejects.toThrow(
      "Package archive contains no files",
    );
  });
});
