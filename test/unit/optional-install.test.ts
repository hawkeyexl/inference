/**
 * The installer generalized past node-llama-cpp (ADR 01022): speech needs
 * `sherpa-onnx-node` and `onnxruntime-web` installed the same way, into the
 * same library-owned prefix.
 *
 * npm and the import are injected, as in llama-install.test.ts: nothing here
 * spawns npm or reaches the network.
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InferenceError } from "../../src/index.js";
import {
  importOptionalPackage,
  optionalPackageStatus,
  resetRuntimeInstall,
  type OptionalPackage,
} from "../../src/providers/llama-install.js";
import type { ExecFn, ExecResult } from "../../src/index.js";

const SHERPA: OptionalPackage = {
  name: "sherpa-onnx-node",
  spec: "sherpa-onnx-node@^2.0.4",
  shim: "sherpa-onnx-node.mjs",
  need: "Speech synthesis",
  defaultExport: true,
};

function prefix(): string {
  return mkdtempSync(join(tmpdir(), "inference-optional-"));
}

function fakeNpm(over: Partial<ExecResult> = {}): ExecFn & { calls: string[][] } {
  const calls: string[][] = [];
  const fn = ((cmd: string[]) => {
    calls.push(cmd);
    return Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false, ...over });
  }) as ExecFn & { calls: string[][] };
  fn.calls = calls;
  return fn;
}

const MODULE = { OfflineTts: class {} } as unknown;
const importShim = (): Promise<unknown> => Promise.resolve(MODULE);
const absent = (): Promise<unknown> =>
  Promise.reject(Object.assign(new Error("not found"), { code: "ERR_MODULE_NOT_FOUND" }));

afterEach(() => {
  resetRuntimeInstall();
  vi.restoreAllMocks();
});

describe("installing an optional package other than node-llama-cpp", () => {
  it("runs npm with that package's spec, into the shared prefix", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const directory = prefix();
    const exec = fakeNpm();
    await importOptionalPackage(SHERPA, { directory, exec, importShim, env: {} });
    expect(exec.calls).toHaveLength(1);
    expect(exec.calls[0]).toContain("sherpa-onnx-node@^2.0.4");
    expect(exec.calls[0]).toContain(directory);
  });

  it("writes its own shim, re-exporting the default export too, since the package is CommonJS", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const directory = prefix();
    await importOptionalPackage(SHERPA, { directory, exec: fakeNpm(), importShim, env: {} });
    const shim = readFileSync(join(directory, "sherpa-onnx-node.mjs"), "utf8");
    expect(shim).toContain('export * from "sherpa-onnx-node"');
    expect(shim).toContain('export { default } from "sherpa-onnx-node"');
    expect(existsSync(join(directory, "loader.mjs"))).toBe(false);
  });

  it("still installs when another package's shim is already there", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const directory = prefix();
    writeFileSync(join(directory, "loader.mjs"), 'export * from "node-llama-cpp";\n');
    const exec = fakeNpm();
    await importOptionalPackage(SHERPA, { directory, exec, importShim, env: {} });
    expect(exec.calls).toHaveLength(1);
  });

  it("names the package and what needs it when installing is refused", async () => {
    const directory = prefix();
    const err = await importOptionalPackage(SHERPA, {
      directory,
      exec: fakeNpm(),
      importShim,
      env: { INFERENCE_NO_AUTO_INSTALL: "1" },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InferenceError);
    expect((err as Error).message).toContain("Speech synthesis needs sherpa-onnx-node");
    expect((err as Error).message).toContain("npm i sherpa-onnx-node@^2.0.4");
  });

  it("leaves no shim when npm fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const directory = prefix();
    await expect(
      importOptionalPackage(SHERPA, {
        directory,
        exec: fakeNpm({ code: 1, stderr: "boom" }),
        importShim,
        env: {},
      }),
    ).rejects.toThrow(/Installing sherpa-onnx-node/);
    expect(existsSync(join(directory, "sherpa-onnx-node.mjs"))).toBe(false);
  });
});

describe("the status of an optional package", () => {
  it("is installable when neither the consumer nor the prefix has it", async () => {
    const directory = prefix();
    const status = await optionalPackageStatus(SHERPA, { directory, env: {}, probeImport: absent });
    expect(status).toEqual({ state: "installable", directory });
  });

  it("is present once its own shim exists, whatever other shims there are", async () => {
    const directory = prefix();
    writeFileSync(join(directory, "loader.mjs"), "");
    expect((await optionalPackageStatus(SHERPA, { directory, env: {}, probeImport: absent })).state).toBe(
      "installable",
    );
    writeFileSync(join(directory, "sherpa-onnx-node.mjs"), "");
    expect((await optionalPackageStatus(SHERPA, { directory, env: {}, probeImport: absent })).state).toBe(
      "present",
    );
  });

  it("is refused under INFERENCE_NO_AUTO_INSTALL, naming the package", async () => {
    const status = await optionalPackageStatus(SHERPA, {
      directory: prefix(),
      env: { INFERENCE_NO_AUTO_INSTALL: "1" },
      probeImport: absent,
    });
    expect(status.state).toBe("refused");
    expect((status as { reason: string }).reason).toContain("sherpa-onnx-node");
  });
});
