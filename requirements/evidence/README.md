# Device evidence for the story gate

Maestro JUnit results from runs on an Android emulator or a physical phone. They are committed because the CI runners
have no emulator. `<name>-device.xml` counts as level e2e-device, `<name>-device-lab.xml` as level device-lab.
`tools/trace/stories-gate.ts` reads every file here on each run (`--no-evidence` turns that off).

How to produce one: [apps/mobile/e2e/README.md](../../apps/mobile/e2e/README.md). Commit only the JUnit file, with paths relative to the
repository root and without host names, device serials or user names.
