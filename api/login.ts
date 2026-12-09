// Served at /login (vercel.json rewrite). See server/handlers.ts.
import { loginGet, loginPost } from "../server/handlers.js";
export const GET = loginGet;
export const POST = loginPost;
