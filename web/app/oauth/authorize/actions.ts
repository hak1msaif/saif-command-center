"use server";
import { redirect } from "next/navigation";
import { db } from "../../../lib/db";
import { baseUrl } from "../../../lib/oauth";
import { requireUser } from "../../../lib/session";
import { AuthorizePageError, issueCode, OAuthError, redirectWith, SCOPES, validateAuthorize, type Scope } from "../../../../src/mcp/oauth";

/** The owner's answer on the consent page. The request is validated again here; nothing from the form is trusted. */
export async function decide(form: FormData): Promise<void> {
  const user = await requireUser("owner");
  const q = new URLSearchParams(String(form.get("q") ?? ""));
  const iss = baseUrl();
  let target: string;
  try {
    const req = await validateAuthorize(db(), iss, q);
    if (form.get("answer") !== "approve") {
      target = redirectWith(req.redirectUri, { error: "access_denied", error_description: "The owner declined", state: req.state, iss });
    } else {
      const picked = form.getAll("scope").map(String).filter((s): s is Scope => (SCOPES as readonly string[]).includes(s));
      const code = await issueCode(db(), user, req, picked);
      target = redirectWith(req.redirectUri, { code, state: req.state, iss });
    }
  } catch (e) {
    if (e instanceof AuthorizePageError) redirect(`/oauth/authorize?${q.toString()}`);
    if (e instanceof OAuthError) target = redirectWith(q.get("redirect_uri")!, { error: e.error, error_description: e.message, state: q.get("state"), iss });
    else throw e;
  }
  redirect(target);
}
