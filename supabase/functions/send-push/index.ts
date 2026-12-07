// Supabase Edge Function "send-push"
// Schickt eine Web-Push-Benachrichtigung an alle Geräte eines Spielers.
// Deploy: Supabase-Dashboard → Edge Functions → send-push → Code ersetzen → Deploy.
// Benötigte Secrets: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT
//   VAPID_SUBJECT muss eine echte Adresse sein, z. B. "mailto:name@gmx.de".
//   Apple (iPhone) lehnt Pushes mit erfundenen Adressen wie "@….local" ab (403 BadJwtToken).

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
// Version fest angeben und robust importieren: Neuere web-push-Versionen haben keinen
// "default"-Export mehr, dann startet die Funktion gar nicht (BootFailure, 503).
import * as webpushModule from "npm:web-push@3.6.7";
// deno-lint-ignore no-explicit-any
const webpush: any = (webpushModule as any).default ?? webpushModule;

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const { targetPlayer, title, body, gameId } = await req.json();
    if (!targetPlayer) return json({ error: 'targetPlayer fehlt' }, 400);

    const vapidPublicKey = Deno.env.get('VAPID_PUBLIC_KEY');
    const vapidPrivateKey = Deno.env.get('VAPID_PRIVATE_KEY');
    const vapidSubject = Deno.env.get('VAPID_SUBJECT');
    if (!vapidPublicKey || !vapidPrivateKey || !vapidSubject) {
      console.error('send-push: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY oder VAPID_SUBJECT fehlt in den Secrets');
      return json({ error: 'VAPID-Secrets fehlen' }, 500);
    }
    webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);

    const supabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    );

    const { data: subs, error } = await supabaseAdmin
      .from('push_subscriptions')
      .select('*')
      .eq('player_name', targetPlayer);

    if (error) {
      console.error('send-push: Abos konnten nicht geladen werden', error.message);
      return json({ error: error.message }, 500);
    }
    if (!subs || subs.length === 0) {
      console.log(`send-push: keine Abos für "${targetPlayer}"`);
      return json({ message: 'No subscriptions found', sent: 0 });
    }

    // Rote Zahl am App-Symbol: Partien, in denen der Spieler jetzt am Zug ist
    let badge = 0;
    for (const [side, column] of [['w', 'white_player'], ['b', 'black_player']]) {
      const { count } = await supabaseAdmin
        .from('games')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'active')
        .eq('turn', side)
        .eq(column, targetPlayer);
      badge += count ?? 0;
    }

    const payload = JSON.stringify({ title, body, gameId, badge });

    let sent = 0;
    let failed = 0;
    await Promise.all(subs.map(async (sub) => {
      const pushSubscription = {
        endpoint: sub.endpoint,
        keys: { p256dh: sub.p256dh, auth: sub.auth },
      };
      try {
        await webpush.sendNotification(pushSubscription, payload);
        sent++;
      } catch (err: any) {
        failed++;
        const host = (() => { try { return new URL(sub.endpoint).host; } catch { return '?'; } })();
        console.error(`send-push: Fehler ${err.statusCode} bei ${host} für "${targetPlayer}": ${err.body ?? err.message}`);
        // Ungültige/abgelaufene Abos automatisch bereinigen
        if (err.statusCode === 410 || err.statusCode === 404) {
          await supabaseAdmin.from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
        }
      }
    }));

    console.log(`send-push: "${targetPlayer}" ${sent} gesendet, ${failed} fehlgeschlagen, Badge ${badge}`);
    return json({ success: failed === 0, sent, failed, badge });
  } catch (err: any) {
    console.error('send-push: unerwarteter Fehler', err?.message);
    return json({ error: err?.message }, 500);
  }
});
