/** GET /api/stt/local — managed model state, independent of engine selection. */
import { manageLocalStt, prepareLocalStt } from "@/src/server";

export const dynamic = "force-dynamic";

export const GET = manageLocalStt;
export const POST = prepareLocalStt;
