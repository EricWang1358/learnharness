/** POST starts the explicit model download; DELETE cancels or removes it. */
import { manageLocalStt } from "@/src/server";

export const dynamic = "force-dynamic";

export const POST = manageLocalStt;
export const DELETE = manageLocalStt;
export const PATCH = manageLocalStt;
