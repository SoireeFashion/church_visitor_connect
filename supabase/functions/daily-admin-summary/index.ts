import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

async function sha256Hex(value: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

function sameDigest(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index++) difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return difference === 0;
}

function serviceKey(): string | undefined {
  const raw = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (raw) {
    const keys = JSON.parse(raw);
    const key = Object.values(keys).find(value => typeof value === "string" && value.startsWith("sb_secret_"));
    if (typeof key === "string") return key;
  }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
}

// Central midnight uses the offset applicable at that midnight, not a fixed seasonal offset.
function centralMidnight(date: string): Date {
  const utcMidnight = Date.parse(date + "T00:00:00Z");
  const probe = new Date(utcMidnight + 6 * 3600000);
  const offset = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago", timeZoneName: "longOffset",
  }).formatToParts(probe).find(part => part.type === "timeZoneName")?.value;
  if (!offset || !/^GMT[+-]\\d{2}:\\d{2}$/.test(offset)) throw new Error("Unable to resolve Central time");
  return new Date(date + "T00:00:00" + offset.slice(3));
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[character] || character));
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);
  const token = req.headers.get("x-summary-token") ?? "";
  if (!/^[a-f0-9]{64}$/.test(token)) return jsonResponse({ error: "Unauthorized" }, 401);
  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceRoleKey = serviceKey();
    const resendApiKey = Deno.env.get("RESEND_API_KEY");

    if (!serviceRoleKey) {
      throw new Error("SUPABASE_SERVICE_ROLE_KEY is not configured.");
    }

    if (!resendApiKey) {
      throw new Error("RESEND_API_KEY is not configured.");
    }

    const admin = createClient(supabaseUrl, serviceRoleKey);

    const {data: auth, error: authError} = await admin.from("daily_summary_scheduler_auth").select("token_sha256").eq("id",true).single();
    if (authError || !auth || !sameDigest(await sha256Hex(token), auth.token_sha256)) {
      return jsonResponse({error:"Unauthorized"}, 401);
    }
    // Get all churches.
    const { data: churches, error: churchesError } = await admin
      .from("churches")
      .select("id, name, slug");

    if (churchesError) {
      throw churchesError;
    }

    if (!churches || churches.length === 0) {
      return jsonResponse({
        success: true,
        churchesProcessed: 0,
        emailsSent: 0,
        message: "No churches found.",
      });
    }

    let churchesProcessed = 0;
    let emailsSent = 0;

    const results: any[] = [];

    for (const church of churches) {
      const { data: allowed, error: gateError } = await admin.rpc("trial_access_allowed", { target_church_id: church.id });
      if (gateError) { results.push({church:church.name,success:false,error:"Access check failed"}); continue; }
      if (allowed !== true) continue;

      /*
       * V1 currently operates in Central Time.
       * We use the Central-Time calendar date for the daily report.
       * This can later become a per-church timezone setting.
       */
      const now = new Date();

      const centralDate = new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Chicago",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(now);

      const startCentral = centralMidnight(centralDate);
      const nextDate = new Date(Date.parse(centralDate + "T00:00:00Z") + 86400000).toISOString().slice(0,10);
      const endCentral = centralMidnight(nextDate);

      // Get today's visitors for this church.
      const { data: visitors, error: visitorsError } = await admin
        .from("visitors")
        .select("id, visit_type, created_at")
        .eq("church_id", church.id)
        .gte("created_at", startCentral.toISOString())
        .lt("created_at", endCentral.toISOString());

      if (visitorsError) {
        console.error(
          `Visitor query failed for ${church.name}:`,
          visitorsError,
        );

        results.push({
          church: church.name,
          success: false,
          error: visitorsError.message,
        });

        continue;
      }

      const totalVisitors = visitors?.length || 0;

      const firstTimeVisitors =
        visitors?.filter((visitor) => {
          const type = String(visitor.visit_type || "")
            .trim()
            .toLowerCase();

          return (
            type === "first time" ||
            type === "first-time" ||
            type === "first_time"
          );
        }).length || 0;

      const returningVisitors =
        visitors?.filter((visitor) => {
          const type = String(visitor.visit_type || "")
            .trim()
            .toLowerCase();

          return (
            type === "returning" ||
            type === "returning visitor" ||
            type === "return"
          );
        }).length || 0;

      // Find active Admin/Pastor users for this church.
      const { data: churchAdmins, error: adminsError } = await admin
        .from("church_users")
        .select(
          "user_id, first_name, last_name, invited_email, role, invitation_status",
        )
        .eq("church_id", church.id)
        .eq("role", "admin")
        .eq("invitation_status", "active");

      if (adminsError) {
        console.error(
          `Admin query failed for ${church.name}:`,
          adminsError,
        );

        results.push({
          church: church.name,
          success: false,
          error: adminsError.message,
        });

        continue;
      }

      const uniqueRecipients = new Set<string>();
      for (const user of churchAdmins || []) {
        let email = String(user.invited_email || "").trim();
        // Established admins may never have been invited via the app.
        if (!email.includes("@") && user.user_id) {
          const { data, error } = await admin.auth.admin.getUserById(user.user_id);
          if (error) console.error("Confirmed admin email lookup failed", church.id);
          if (data?.user?.email_confirmed_at) email = data.user.email || "";
        }
        if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) uniqueRecipients.add(email.toLowerCase());
      }
      const recipients = [...uniqueRecipients];

      if (recipients.length === 0) {
        results.push({
          church: church.name,
          success: true,
          totalVisitors,
          firstTimeVisitors,
          returningVisitors,
          emailsSent: 0,
          message: "No active Admin/Pastor email addresses found.",
        });

        churchesProcessed++;
        continue;
      }

      const displayDate = new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Chicago",
        month: "long",
        day: "numeric",
        year: "numeric",
      }).format(now);

      let churchEmailsSent = 0;

      for (const email of recipients) {
        const response = await fetch(
          "https://api.resend.com/emails",
          {
            method: "POST",

            headers: {
              Authorization: `Bearer ${resendApiKey}`,
              "Content-Type": "application/json",
              "Idempotency-Key": `daily-summary/${church.id}/${centralDate}/${await sha256Hex(email)}`,
            },

            body: JSON.stringify({
              from:
                "Visitor Connect <editor@soireefashionmagazine.com>",

              to: [email],

              subject:
                `Daily Visitor Summary — ${church.name}`,

              html: `
                <div style="
                  font-family:Arial,sans-serif;
                  max-width:600px;
                  margin:0 auto;
                  color:#222;
                ">

                  <h2 style="margin-bottom:8px;">
                    Daily Visitor Summary
                  </h2>

                  <p style="
                    font-size:18px;
                    margin-top:0;
                  ">
                    <strong>${escapeHtml(church.name)}</strong><br>
                    ${displayDate}
                  </p>

                  <div style="
                    background:#f5f5f5;
                    padding:24px;
                    border-radius:8px;
                    margin:24px 0;
                  ">

                    <div style="
                      font-size:32px;
                      font-weight:bold;
                      margin-bottom:20px;
                    ">
                      ${totalVisitors}
                      ${
                        totalVisitors === 1
                          ? "Visitor Today"
                          : "Visitors Today"
                      }
                    </div>

                    <p style="
                      font-size:17px;
                      margin:8px 0;
                    ">
                      <strong>First-Time Visitors:</strong>
                      ${firstTimeVisitors}
                    </p>

                    <p style="
                      font-size:17px;
                      margin:8px 0;
                    ">
                      <strong>Returning Visitors:</strong>
                      ${returningVisitors}
                    </p>

                  </div>

                  <p>
                    Your visitor records and follow-up activity
                    are available in Visitor Connect.
                  </p>

                  <p style="margin-top:28px;">
                    <strong>Visitor Connect</strong><br>
                    <span style="color:#666;">
                      From first visit to meaningful follow-up.
                    </span>
                  </p>

                </div>
              `,
            }),
          },
        );

        if (!response.ok) {
          console.error("Daily summary email failed", church.id, response.status);
          continue;
        }

        churchEmailsSent++;
        emailsSent++;
      }

      churchesProcessed++;

      results.push({
        church: church.name,
        success: churchEmailsSent === recipients.length,
        totalVisitors,
        firstTimeVisitors,
        returningVisitors,
        emailsSent: churchEmailsSent,
      });
    }

    console.log("Daily admin summary complete:", results);

    return jsonResponse({
      success: results.every(result => result.success),
      churchesProcessed,
      emailsSent,
      results,
    }, results.every(result => result.success) ? 200 : 502);
  } catch (error) {
    console.error("daily-admin-summary error:", error);

    return jsonResponse(
      {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Unknown error",
      },
      400,
    );
  }
});

function jsonResponse(data: any, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
    },
  });
}
