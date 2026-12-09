// /api/fn/<name> (vercel.json rewrite → /api/fn?name=<name>): the ported Supabase Edge Functions.
import { fnHandler, parseFnName } from "../server/api.js";
const handle = (request: Request) => fnHandler(request, parseFnName(new URL(request.url)));
export const GET = handle;
export const POST = handle;
export const OPTIONS = handle;
