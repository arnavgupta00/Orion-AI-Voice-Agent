import { Hono } from "hono";
import type { Env } from "../env.js";

const route = new Hono<{ Bindings: Env }>();

route.get("/", (c) => c.json({ ok: true, ts: Date.now() }));

export default route;
