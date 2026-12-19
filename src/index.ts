// Bootstrap barriers must complete before business modules capture environment values.
await import("dotenv/config");
await import("./database/startupPreflight");
await import("./config/loadStartupSettings");
await import("./server");

export {};
