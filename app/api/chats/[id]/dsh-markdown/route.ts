import { dshMarkdownGet } from "@/src/server";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
	return dshMarkdownGet(request, (await params).id);
}
