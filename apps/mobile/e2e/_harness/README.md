# Shared Maestro helpers

Sub-flows the device tests include with `runFlow` (sign-in to an event, camera permission, network on and off,
restart, the layout check), plus `run.sh`, which runs any set of flows into one `junit-device.xml` for the story gate.
Helpers are never run on their own. How to set up the emulator, the backend and the fixture build, and how to write a
flow: [../README.md](../README.md).
