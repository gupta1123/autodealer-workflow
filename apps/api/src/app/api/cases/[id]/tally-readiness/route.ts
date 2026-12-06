import { withTeamAccess } from "@/lib/access/route-boundary";
import { jsonWithCors, optionsWithCors } from "@/lib/api/cors";
import { requireRequestUser } from "@/lib/api/request-auth";

export function OPTIONS(request: Request) {
  return optionsWithCors(request);
}

async function GETHandler(request: Request) {
  const user = await requireRequestUser(request);
  if (!user) {
    return jsonWithCors(request, { error: "Unauthorized" }, { status: 401 });
  }
  return jsonWithCors(
    request,
    {
      error: "This endpoint has been replaced by /api/cases/[id]/tally-posting.",
      replacement: "/api/cases/[id]/tally-posting",
    },
    { status: 410 }
  );
}

export const GET = withTeamAccess(GETHandler);
