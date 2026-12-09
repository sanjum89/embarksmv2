// Served at /logout (vercel.json rewrite). See server/handlers.ts.
import { logout } from "../server/handlers.js";
export const GET = logout;
export const POST = logout;
