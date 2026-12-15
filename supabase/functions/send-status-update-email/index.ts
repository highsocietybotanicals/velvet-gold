import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { sendRawEmail } from "../_shared/transactional-email-templates/send-raw-email.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

function jsonResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function requireServiceRoleOrAdmin(req: Request, serviceClient: any): Promise<Response | null> {
  const authHeader = req.headers.get("Authorization");
  if (!authHeader?.startsWith("Bearer ")) return jsonResponse({ error: "Unauthorized" }, 401);

  const token = authHeader.replace("Bearer ", "");
  if (token === Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")) return null;

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? Deno.env.get("SUPABASE_PUBLISHABLE_KEY");
  if (!anonKey) return jsonResponse({ error: "Authentication unavailable" }, 500);

  const authClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authHeader } },
  });
  const { data, error } = await authClient.auth.getClaims(token);
  const claims = data?.claims;
  if (error || !claims) return jsonResponse({ error: "Unauthorized" }, 401);
  if (claims.role === "service_role") return null;

  const userId = claims.sub;
  if (!userId) return jsonResponse({ error: "Unauthorized" }, 401);

  const { data: role, error: roleError } = await serviceClient
    .from("user_roles")
    .select("id")
    .eq("user_id", userId)
    .eq("role", "admin")
    .maybeSingle();

  if (roleError || !role) return jsonResponse({ error: "Forbidden" }, 403);
  return null;
}

const STATUS_LABELS: Record<string, { label: string; emoji: string; message: string; color: string; withTracking?: boolean }> = {
  preparing: {
    label: "En préparation",
    emoji: "📦",
    message: "Ta commande est en cours de préparation par notre équipe. On met tout en œuvre pour que ce soit parfait !",
    color: "#f59e0b",
  },
  shipped: {
    label: "Expédiée",
    emoji: "🚀",
    message: "Ta commande vient d'être expédiée ! Elle est en route vers toi.",
    color: "#3b82f6",
    withTracking: true,
  },
  in_delivery: {
    label: "En livraison",
    emoji: "🚚",
    message: "Le livreur est en chemin ! Tu devrais recevoir ta commande très bientôt.",
    color: "#8b5cf6",
  },
  delivered: {
    label: "Livrée",
    emoji: "✅",
    message: "Ta commande est bien livrée. Merci pour ta confiance !",
    color: "#22c55e",
  },
  cancelled: {
    label: "Annulée",
    emoji: "❌",
    message: "Ta commande a été annulée. Si tu as des questions, n'hésite pas à nous contacter.",
    color: "#ef4444",
  },
};

// Invitation à donner son avis (mail « Livrée » d'une commande de particulier).
const SITE_URL = "https://highsocietybotanicals.com";
const GOOGLE_REVIEW_URL = "https://search.google.com/local/writereview?placeid=ChIJG_5mA154Dq8RILxWpjgfV4A";

function escapeHtml(value: string): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const { orderId, newStatus } = await req.json();

    if (!orderId || !newStatus) {
      return new Response(JSON.stringify({ error: "Missing orderId or newStatus" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const statusInfo = STATUS_LABELS[newStatus];
    if (!statusInfo) {
      console.log("No email for status:", newStatus);
      return new Response(JSON.stringify({ success: true, status: "no_email_for_status" }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    const authError = await requireServiceRoleOrAdmin(req, supabase);
    if (authError) return authError;

    // Fetch order
    const { data: order, error: orderError } = await supabase
      .from("orders")
      .select("*")
      .eq("id", orderId)
      .single();

    if (orderError || !order) {
      console.error("Order not found:", orderId);
      return new Response(JSON.stringify({ error: "Order not found" }), {
        status: 404,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Get recipient email
    let recipientEmail = order.guest_email;
    let recipientName = order.guest_name || "";

    if (order.user_id) {
      const { data: profile } = await supabase
        .from("profiles")
        .select("email, full_name")
        .eq("id", order.user_id)
        .single();
      if (profile) {
        recipientEmail = profile.email;
        recipientName = profile.full_name || "";
      }
    }

    if (!recipientEmail) {
      console.log("No email for order (skipping):", orderId);
      return new Response(JSON.stringify({ success: true, status: "skipped_no_email" }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const orderNumber = order.display_order_number || `HSB-${String(order.order_number).padStart(6, "0")}`;
    const firstName = recipientName.split(" ")[0] || "";
    const greetingLine = firstName ? `Salut ${firstName}` : "Hey";

    // Build status timeline from history
    const { data: history } = await supabase
      .from("order_status_history")
      .select("new_status, created_at")
      .eq("order_id", orderId)
      .order("created_at", { ascending: true });

    const timelineRows = (history || []).map((h: any) => {
      const info = STATUS_LABELS[h.new_status];
      if (!info) return "";
      const date = new Date(h.created_at);
      const dateStr = date.toLocaleDateString("fr-FR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
      const isLatest = h.new_status === newStatus;
      return `<tr><td style="padding:8px 12px;color:${isLatest ? info.color : '#888'};font-weight:${isLatest ? '700' : '400'};font-size:14px;">${info.emoji} ${info.label}</td><td style="padding:8px 12px;color:#999;font-size:13px;text-align:right;">${dateStr}</td></tr>`;
    }).join("");

    // Invitation à donner son avis : seulement dans le mail « Livrée », jamais pour une commande pro.
    let reviewHtml = "";
    let reviewTextLines: string[] = [];
    if (newStatus === "delivered" && order.order_channel !== "pro") {
      // Noter sur le site demande un compte client : les fiches ne sont proposées qu'à ceux qui en ont un.
      let reviewProducts: { id: string; name: string }[] = [];
      if (order.user_id) {
        const { data: items } = await supabase
          .from("order_items")
          .select("product_id")
          .eq("order_id", orderId);
        const productIds = Array.from(
          new Set((items || []).map((i: any) => String(i.product_id || "")).filter(Boolean)),
        ) as string[];
        if (productIds.length > 0) {
          const { data: products } = await supabase
            .from("products")
            .select("id, name")
            .in("id", productIds)
            .eq("is_active", true);
          reviewProducts = ((products || []) as { id: string; name: string }[]).slice(0, 6);
        }
      }
      const reviewIntro = "Quand tu auras eu le temps de découvrir ta commande, dis-nous ce que tu en penses, en bien comme en moins bien. Deux minutes suffisent, et ton avis aide les prochains clients à choisir.";
      const reviewSiteIntro = "Tu peux aussi noter un produit sur le site, connecté à ton compte :";
      const productLinksHtml = reviewProducts
        .map((p) => `<a href="${SITE_URL}/produit/${encodeURIComponent(p.id)}" target="_blank" style="color:#d4af37;font-size:14px;line-height:2;">${escapeHtml(p.name)}</a>`)
        .join("<br>");
      reviewHtml = [
        '<div style="background-color:#1a1a1a;border:1px solid #2a2a2a;border-radius:8px;padding:24px;margin-bottom:24px;text-align:center;">',
        '<h3 style="color:#d4af37;font-size:14px;font-weight:500;margin:0 0 12px;text-transform:uppercase;letter-spacing:1px;">Ton avis compte</h3>',
        `<p style="color:#e0e0e0;font-size:15px;line-height:1.6;margin:0 0 20px;">${reviewIntro}</p>`,
        `<a href="${GOOGLE_REVIEW_URL}" target="_blank" style="display:inline-block;background:#d4af37;color:#111111;text-decoration:none;padding:12px 28px;border-radius:6px;font-size:14px;font-weight:600;">Donner mon avis sur Google</a>`,
        productLinksHtml
          ? `<p style="color:#bbb;font-size:14px;line-height:1.6;margin:20px 0 4px;">${reviewSiteIntro}</p><p style="margin:0;">${productLinksHtml}</p>`
          : "",
        "</div>",
      ].join("");
      reviewTextLines = [
        "Ton avis compte",
        reviewIntro,
        `Donner mon avis sur Google : ${GOOGLE_REVIEW_URL}`,
        ...(reviewProducts.length > 0
          ? [reviewSiteIntro, ...reviewProducts.map((p) => `- ${p.name} : ${SITE_URL}/produit/${encodeURIComponent(p.id)}`)]
          : []),
        "",
      ];
    }

    const htmlEmail = [
      '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>',
      '<body style="margin:0;padding:0;background-color:#0a0a0a;font-family:Segoe UI,Tahoma,Geneva,Verdana,sans-serif;">',
      '<div style="max-width:640px;margin:0 auto;background-color:#111111;">',
      '<div style="background:linear-gradient(135deg,#1a1a1a 0%,#111111 100%);padding:40px 32px;text-align:center;border-bottom:2px solid #d4af37;">',
      '<h1 style="margin:0;font-size:28px;color:#d4af37;letter-spacing:2px;font-weight:300;">HIGH SOCIETY</h1>',
      '<p style="margin:4px 0 0;font-size:12px;color:#888;letter-spacing:4px;text-transform:uppercase;">Botanicals</p></div>',
      '<div style="padding:40px 32px;">',
      `<p style="color:#e0e0e0;font-size:18px;line-height:1.6;margin:0 0 16px;">${greetingLine}</p>`,
      `<div style="background:linear-gradient(135deg,#1a1507 0%,#2a200a 100%);border:1px solid #d4af37;border-radius:8px;padding:16px 24px;margin-bottom:24px;text-align:center;"><p style="margin:0;color:#999;font-size:12px;text-transform:uppercase;letter-spacing:2px;">Commande</p><p style="margin:4px 0 0;color:#d4af37;font-size:24px;font-weight:700;letter-spacing:1px;">${orderNumber}</p></div>`,
      `<div style="background-color:#1a1a1a;border-left:4px solid ${statusInfo.color};border-radius:0 8px 8px 0;padding:20px 24px;margin-bottom:24px;">`,
      `<p style="margin:0 0 8px;color:${statusInfo.color};font-size:20px;font-weight:700;">${statusInfo.emoji} ${statusInfo.label}</p>`,
      `<p style="margin:0;color:#e0e0e0;font-size:15px;line-height:1.6;">${statusInfo.message}</p></div>`,
      // Tracking link for shipped orders
      (statusInfo as any).withTracking && order.tracking_number
        ? `<div style="background:linear-gradient(135deg,#0a1628 0%,#1a2a4a 100%);border:1px solid #3b82f6;border-radius:8px;padding:20px 24px;margin-bottom:24px;text-align:center;"><p style="margin:0 0 8px;color:#93c5fd;font-size:12px;text-transform:uppercase;letter-spacing:2px;">Numéro de suivi Colissimo</p><p style="margin:0 0 16px;color:#fff;font-size:20px;font-weight:700;font-family:monospace;letter-spacing:2px;">${order.tracking_number}</p><a href="${order.tracking_url || 'https://www.laposte.fr/outils/suivre-vos-envois?code=' + order.tracking_number}" target="_blank" style="display:inline-block;background:#3b82f6;color:#fff;text-decoration:none;padding:12px 28px;border-radius:6px;font-size:14px;font-weight:600;">Suivre mon colis sur La Poste</a></div>`
        : '',
      timelineRows ? `<div style="background-color:#1a1a1a;border-radius:8px;padding:20px 24px;margin-bottom:24px;"><h3 style="color:#d4af37;font-size:14px;font-weight:500;margin:0 0 12px;text-transform:uppercase;letter-spacing:1px;">Suivi de ta commande</h3><table style="width:100%;border-collapse:collapse;">${timelineRows}</table></div>` : '',
      reviewHtml,
      '<p style="color:#bbb;font-size:15px;line-height:1.7;margin:0 0 8px;">Une question ? Réponds simplement à cet e-mail.</p>',
      '<p style="color:#e0e0e0;font-size:15px;line-height:1.7;margin:16px 0 0;">À très vite,<br><span style="color:#d4af37;">L\'équipe HSB</span></p>',
      '</div>',
      '<div style="background-color:#0a0a0a;padding:32px;text-align:center;border-top:1px solid #2a2a2a;">',
      '<p style="color:#d4af37;font-size:14px;margin:0 0 8px;font-weight:500;">High Society Botanicals</p>',
      '<p style="color:#666;font-size:12px;margin:0 0 4px;">contacts@highsocietybotanicals.com</p>',
      '<p style="color:#666;font-size:12px;margin:0;">highsocietybotanicals.com</p></div>',
      '</div></body></html>',
    ].join("");

    const textContent = [
      greetingLine,
      "",
      `Commande ${orderNumber}`,
      "",
      `${statusInfo.emoji} ${statusInfo.label}`,
      statusInfo.message,
      "",
      ...((statusInfo as any).withTracking && order.tracking_number
        ? [`N° de suivi Colissimo : ${order.tracking_number}`, `Suivre mon colis : ${order.tracking_url || 'https://www.laposte.fr/outils/suivre-vos-envois?code=' + order.tracking_number}`, ""]
        : []),
      ...(history || []).map((h: any) => {
        const info = STATUS_LABELS[h.new_status];
        if (!info) return "";
        const date = new Date(h.created_at);
        return `${info.emoji} ${info.label} - ${date.toLocaleDateString("fr-FR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}`;
      }).filter(Boolean),
      "",
      ...reviewTextLines,
      "À très vite,",
      "L'équipe HSB",
    ].join("\n");

    const sendResult = await sendRawEmail({
      to: recipientEmail,
      subject: `${statusInfo.emoji} ${orderNumber} - ${statusInfo.label}`,
      text: textContent,
      html: htmlEmail,
      label: "status_update",
      idempotencyKey: `status-update-${orderId}-${newStatus}`,
      replyTo: "contacts@highsocietybotanicals.com",
    });

    const { error: logError } = await supabase.from("email_send_log").insert({
      template_name: "status_update",
      recipient_email: recipientEmail,
      status: sendResult.sent ? "sent" : "suppressed",
      metadata: { order_id: orderId, order_number: orderNumber, new_status: newStatus },
    });
    if (logError) console.error("Status email log failed", { code: logError.code, message: logError.message });

    console.log(`Status update email sent to ${recipientEmail} for ${orderNumber} -> ${newStatus}`);

    return new Response(JSON.stringify({ success: true }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (error) {
    console.error("Status update email error:", error);
    return new Response(JSON.stringify({ error: "Failed to send email" }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
