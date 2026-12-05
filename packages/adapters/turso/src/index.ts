import { createTursoAdapter } from "./adapter.js";

export { meta } from "./meta.js";
export { createTursoAdapter, TURSO_API, tursoLocation, type TursoAdapterOptions } from "./adapter.js";

export const adapter = createTursoAdapter();
export default adapter;
