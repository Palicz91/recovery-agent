// supabase/functions/recovery-agent/index.ts
//
// AI-powered subscription cancellation recovery agent.
// Triggered by Stripe webhook on cancel → schedules delayed processing →
// AI drafts personalized email → Telegram approval → sends via Resend.
//
// See config.js for all customizable settings.
// See setup.sql for database migration.
// See README.md for full setup guide.

import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient } from 'jsr:@supabase/supabase-js@2';

// ── Environment variables ──

const GOOGLE_GEMINI_API_KEY = Deno.env.get('GOOGLE_GEMINI_API_KEY')!;
const RECOVERY_TG_BOT_TOKEN = Deno.env.get('RECOVERY_TG_BOT_TOKEN')!;
const RECOVERY_TG_CHAT_ID = Deno.env.get('RECOVERY_TG_CHAT_ID')!;
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY')!;
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

// ── Configuration (edit config.js, then paste values here) ──
// In production, import from your config or set as env vars.

const PRODUCT_NAME = Deno.env.get('PRODUCT_NAME') || 'YourSaaS';
const FOUNDER_NAME = Deno.env.get('FOUNDER_NAME') || 'Founder';
const FROM_EMAIL = Deno.env.get('FROM_EMAIL') || `${FOUNDER_NAME} <hello@yourdomain.com>`;
const REPLY_TO_EMAIL = Deno.env.get('REPLY_TO_EMAIL') || 'hello@yourdomain.com';
const AI_MODEL = Deno.env.get('AI_MODEL') || 'gemini-2.5-flash';
const DELAY_MINUTES = parseInt(Deno.env.get('RECOVERY_DELAY_MINUTES') || '120');
const DEDUP_DAYS = parseInt(Deno.env.get('RECOVERY_DEDUP_DAYS') || '30');
const MAX_PER_DAY = parseInt(Deno.env.get('RECOVERY_MAX_PER_DAY') || '5');

// ── Gemini API helper ──

async function callGemini(
  model: string,
  systemPrompt: string,
  userMessage: string,
  maxTokens: number = 8192,
  temperature: number = 0.8
): Promise<string> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GOOGLE_GEMINI_API_KEY}`;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: [{ text: `${systemPrompt}\n\n---\n\n${userMessage}` }],
        },
      ],
      generationConfig: {
        maxOutputTokens: maxTokens,
        temperature: temperature,
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    console.error(`Gemini API error (${model}):`, res.status, errText.slice(0, 300));
    throw new Error(`Gemini API ${res.status}: ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  const text = data.candidates?.[0]?.content?.parts
    ?.map((p: any) => p.text)
    .join('') || '';

  const usage = data.usageMetadata || {};
  console.log(`[Gemini ${model}] prompt=${usage.promptTokenCount || 0} output=${usage.candidatesTokenCount || 0}`);

  return text;
}

// ── Recovery strategy prompt ──
// CUSTOMIZE THIS for your product. The few-shot examples are critical for quality.

function buildRecoveryPrompt(language: string): string {
  return `<role>
You are writing a personal recovery email from ${FOUNDER_NAME}, founder of ${PRODUCT_NAME}.
</role>

<rules>
DO THESE:
- Write plain text. No HTML, no formatting. Like a Gmail from a friend.
- Keep under 100 words. Under 50 is even better.
- Reference their SPECIFIC usage numbers. This triggers loss aversion.
- End with ONE simple question. Not a CTA, a question.
- Use their business/account name at least once.
- Sound like a real person checking in, not a company sending a template.
- Use contractions. Start sentences with And, But, So.

NEVER DO THESE:
- Never guilt trip. Never say "we're sad to see you go."
- Never list features. They already know the features.
- Never use: leverage, utilize, facilitate, streamline, robust, innovative, seamless.
- Never end with "Hope this helps" or "Best regards."
- Never include unsubscribe links or footers.
</rules>

<strategy_logic>
Pick ONE strategy based on data:

HIGH engagement (above usage threshold, active recently) + cancel = likely price
→ Strategy: discount. Offer: 50% off next 3 months. 48 hour deadline.

MEDIUM engagement (moderate usage) + cancel = not seeing full value
→ Strategy: value_reminder. No discount. Show what they're losing with exact numbers.

LOW engagement (barely used) + cancel = setup/adoption issue
→ Strategy: setup_help. Offer: free 15-min setup call.

NEVER STARTED (zero usage) + cancel = wrong fit or forgot
→ Strategy: let_go OR personal_call. Under 2 months: offer call. Over 2 months: let_go.
</strategy_logic>

<task>
Analyze the customer data below. Pick the right strategy.
Write the email in ${language === 'hu' ? 'casual Hungarian' : 'English'}.

RESPOND WITH ONLY a JSON object:
{"likely_reason": "one sentence", "engagement_level": "high|medium|low|never_started", "recovery_strategy": "discount|value_reminder|setup_help|personal_call|let_go", "discount_suggestion": "none|50_percent_3months|free_month", "subject_line": "short, personal, includes business name if possible", "email_body": "the full email, plain text, under 100 words"}
</task>`;
}

// ── Gather customer data ──
// CUSTOMIZE: adjust queries to match your database schema.

interface CustomerData {
  user_id: string | null;
  email: string;
  customer_id: string;
  language: string;
  business_name: string;
  subscription_months: number;
  plan_amount: string;
  plan_currency: string;
  billing_interval: string;
  usage_stats: Record<string, number>;
  features_enabled: Record<string, boolean>;
  last_activity_date: string | null;
  days_since_last_activity: number | null;
  onboarding_completed: boolean;
}

async function gatherCustomerData(customerId: string): Promise<CustomerData | null> {
  // 1. Get subscription
  const { data: sub } = await supabase
    .from('stripe_subscriptions')
    .select('*')
    .eq('customer_id', customerId)
    .maybeSingle();

  if (!sub) {
    console.error(`No subscription found for customer: ${customerId}`);
    return null;
  }

  const userId = sub.user_id;
  const email = sub.email;

  if (!userId && !email) {
    console.error(`No user_id or email for customer: ${customerId}`);
    return null;
  }

  // 2. Get user info (language, name)
  // CUSTOMIZE: change table name and columns to match your schema
  const { data: user } = await supabase
    .from('free_trials')
    .select('language, name, business_name')
    .eq(userId ? 'user_id' : 'email', userId || email)
    .maybeSingle();

  // 3. Get business profile (optional)
  // CUSTOMIZE: change or remove this if you don't have a business profiles table
  const { data: business } = userId
    ? await supabase
        .from('business_profiles')
        .select('business_name, business_type, country, primary_goal, completed_onboarding, whatsapp_enabled, wallet_enabled')
        .eq('user_id', userId)
        .eq('is_primary', true)
        .maybeSingle()
    : { data: null };

  // 4. Get usage data
  // CUSTOMIZE: change these queries to match your product's usage tables
  const { data: projects } = userId
    ? await supabase.from('wheel_projects').select('id, prizes').eq('user_id', userId)
    : { data: null };

  const projectIds = (projects || []).map((p: any) => p.id);

  let usageStats: Record<string, number> = {
    total_actions: 0,
    unique_users: 0,
    total_redeemed: 0,
    total_review_clicks: 0,
    wallet_installs: 0,
  };
  let lastActivityDate: string | null = null;

  if (projectIds.length > 0) {
    const { data: records } = await supabase
      .from('reward_codes')
      .select('user_email, redeemed, review_clicked_at, wallet_pass_installed, created_at')
      .in('wheel_project_id', projectIds);

    if (records) {
      usageStats.total_actions = records.length;
      usageStats.unique_users = new Set(records.map((r: any) => r.user_email).filter(Boolean)).size;
      usageStats.total_redeemed = records.filter((r: any) => r.redeemed).length;
      usageStats.total_review_clicks = records.filter((r: any) => r.review_clicked_at).length;
      usageStats.wallet_installs = records.filter((r: any) => r.wallet_pass_installed).length;

      const dates = records.map((r: any) => r.created_at).filter(Boolean).sort();
      lastActivityDate = dates.length > 0 ? dates[dates.length - 1] : null;
    }
  }

  // Calculate subscription duration
  const subStart = sub.current_period_start
    ? new Date(sub.current_period_start * 1000)
    : new Date(sub.created_at);
  const monthsActive = Math.max(1, Math.round((Date.now() - subStart.getTime()) / (30 * 24 * 3600 * 1000)));

  const daysSinceLastActivity = lastActivityDate
    ? Math.round((Date.now() - new Date(lastActivityDate).getTime()) / (24 * 3600 * 1000))
    : null;

  return {
    user_id: userId,
    email: email || '',
    customer_id: customerId,
    language: user?.language || 'en',
    business_name: business?.business_name || user?.business_name || '(unknown)',
    subscription_months: monthsActive,
    plan_amount: sub.price_amount ? `${(sub.price_amount / 100).toFixed(2)}` : 'unknown',
    plan_currency: sub.price_currency || 'usd',
    billing_interval: sub.billing_interval || 'month',
    usage_stats: usageStats,
    features_enabled: {
      whatsapp: business?.whatsapp_enabled || false,
      wallet: business?.wallet_enabled || false,
    },
    last_activity_date: lastActivityDate,
    days_since_last_activity: daysSinceLastActivity,
    onboarding_completed: business?.completed_onboarding || false,
  };
}

// ── Generate recovery strategy ──

async function generateRecoveryStrategy(data: CustomerData): Promise<any> {
  const prompt = buildRecoveryPrompt(data.language);

  const statsLines = Object.entries(data.usage_stats)
    .map(([key, val]) => `${key}: ${val}`)
    .join('\n');

  const featuresLines = Object.entries(data.features_enabled)
    .map(([key, val]) => `${key}: ${val}`)
    .join('\n');

  const dataForAI = `CUSTOMER DATA:
Business: ${data.business_name}
Email: ${data.email}
Language: ${data.language}
Plan: ${data.plan_amount} ${data.plan_currency}/${data.billing_interval}
Active for: ${data.subscription_months} months
Onboarding completed: ${data.onboarding_completed}

USAGE STATS:
${statsLines}
Last activity: ${data.last_activity_date || 'never'}
Days since last activity: ${data.days_since_last_activity ?? 'no activity'}

FEATURES ENABLED:
${featuresLines}`;

  const response = await callGemini(AI_MODEL, prompt, dataForAI, 8192, 0.8);

  try {
    const jsonMatch = response.match(/\{[\s\S]*\}/);
    if (jsonMatch) return JSON.parse(jsonMatch[0]);
  } catch (e) {
    console.error('Failed to parse recovery strategy JSON:', e);
  }

  throw new Error('Failed to generate recovery strategy');
}

// ── Telegram with inline buttons ──

async function sendRecoveryForApproval(
  data: CustomerData,
  strategy: any,
  recoveryId: string
): Promise<void> {
  const emoji: Record<string, string> = {
    high: '🟢', medium: '🟡', low: '🟠', never_started: '🔴',
  };

  const mainStat = data.usage_stats.total_actions || 0;

  const message = `🔄 <b>RECOVERY AGENT</b>

<b>${data.business_name}</b>
📧 ${data.email}
💰 ${data.plan_amount} ${data.plan_currency}/${data.billing_interval} × ${data.subscription_months}mo

${emoji[strategy.engagement_level] || '⚪'} Engagement: <b>${strategy.engagement_level}</b>
🎯 Strategy: <b>${strategy.recovery_strategy}</b>
🎁 Discount: ${strategy.discount_suggestion}
💡 ${strategy.likely_reason}

📊 Usage: ${mainStat} actions, ${data.usage_stats.unique_users || 0} users

<b>Subject:</b> ${strategy.subject_line}

<b>Email draft:</b>
${strategy.email_body}`;

  await fetch(
    `https://api.telegram.org/bot${RECOVERY_TG_BOT_TOKEN}/sendMessage`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: RECOVERY_TG_CHAT_ID,
        text: message.slice(0, 4000),
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: {
          inline_keyboard: [
            [
              { text: '✅ Send', callback_data: `ra:${recoveryId}` },
              { text: '✏️ Edit', callback_data: `re:${recoveryId}` },
              { text: '⏭️ Skip', callback_data: `rs:${recoveryId}` },
            ],
          ],
        },
      }),
    }
  );
}

// ── Send email via Resend ──

async function sendRecoveryEmail(email: string, subject: string, body: string): Promise<boolean> {
  const htmlBody = body
    .split('\n\n')
    .map((p: string) => `<p>${p.replace(/\n/g, '<br>')}</p>`)
    .join('');

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${RESEND_API_KEY}`,
    },
    body: JSON.stringify({
      from: FROM_EMAIL,
      to: email,
      subject,
      html: htmlBody,
      reply_to: REPLY_TO_EMAIL,
    }),
  });

  if (!res.ok) {
    console.error('Resend error:', await res.text());
    return false;
  }
  return true;
}

// ── Main handler ──

Deno.serve(async (req) => {
  try {
    if (req.method !== 'POST') {
      return new Response(JSON.stringify({
        status: 'ok',
        message: 'Recovery Agent. POST with {customer_id} to trigger, or Telegram callback.',
      }), { headers: { 'Content-Type': 'application/json' } });
    }

    const body = await req.json();

    // ── Telegram callback handler ──
    if (body.callback_query) {
      const callbackData = body.callback_query.data || '';
      const chatId = body.callback_query.message?.chat?.id;
      const messageId = body.callback_query.message?.message_id;
      const [action, recoveryId] = callbackData.split(':');

      // APPROVE or RETRY
      if (action === 'ra' && recoveryId) {
        const { data: attempt } = await supabase
          .from('recovery_attempts')
          .select('*')
          .eq('id', recoveryId)
          .single();

        if (attempt && (attempt.status === 'pending_approval' || attempt.status === 'send_failed')) {
          const sent = await sendRecoveryEmail(attempt.email, attempt.subject_line, attempt.email_body);

          await supabase
            .from('recovery_attempts')
            .update({ status: sent ? 'sent' : 'send_failed', sent_at: sent ? new Date().toISOString() : null })
            .eq('id', recoveryId);

          await fetch(`https://api.telegram.org/bot${RECOVERY_TG_BOT_TOKEN}/editMessageReplyMarkup`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: chatId,
              message_id: messageId,
              reply_markup: { inline_keyboard: [[{ text: sent ? '✅ Sent!' : '🔄 Retry', callback_data: sent ? 'noop' : `ra:${recoveryId}` }]] },
            }),
          });
        }

        await fetch(`https://api.telegram.org/bot${RECOVERY_TG_BOT_TOKEN}/answerCallbackQuery`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ callback_query_id: body.callback_query.id, text: 'Done' }),
        });

        return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json' } });
      }

      // EDIT
      if (action === 're' && recoveryId) {
        await fetch(`https://api.telegram.org/bot${RECOVERY_TG_BOT_TOKEN}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            text: `✏️ Reply with the edited email body for recovery ${recoveryId}`,
            reply_markup: { force_reply: true, selective: true },
          }),
        });

        await supabase.from('recovery_attempts').update({ status: 'editing' }).eq('id', recoveryId);

        await fetch(`https://api.telegram.org/bot${RECOVERY_TG_BOT_TOKEN}/editMessageReplyMarkup`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            message_id: messageId,
            reply_markup: { inline_keyboard: [[{ text: '✏️ Editing...', callback_data: 'noop' }]] },
          }),
        });

        await fetch(`https://api.telegram.org/bot${RECOVERY_TG_BOT_TOKEN}/answerCallbackQuery`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ callback_query_id: body.callback_query.id, text: 'Reply with edited email' }),
        });

        return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json' } });
      }

      // SKIP
      if (action === 'rs' && recoveryId) {
        await supabase.from('recovery_attempts').update({ status: 'skipped' }).eq('id', recoveryId);

        await fetch(`https://api.telegram.org/bot${RECOVERY_TG_BOT_TOKEN}/editMessageReplyMarkup`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            message_id: messageId,
            reply_markup: { inline_keyboard: [[{ text: '⏭️ Skipped', callback_data: 'noop' }]] },
          }),
        });

        await fetch(`https://api.telegram.org/bot${RECOVERY_TG_BOT_TOKEN}/answerCallbackQuery`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ callback_query_id: body.callback_query.id, text: 'Skipped' }),
        });

        return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json' } });
      }

      return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json' } });
    }

    // ── Telegram reply handler (edited email body) ──
    if (body.message?.reply_to_message?.text?.includes('Reply with the edited email body')) {
      const replyText = body.message.text || '';
      const chatId = body.message.chat?.id;

      const idMatch = body.message.reply_to_message.text.match(/recovery ([a-f0-9-]+)/);
      const recoveryId = idMatch?.[1];

      if (recoveryId && replyText.trim()) {
        await supabase
          .from('recovery_attempts')
          .update({ email_body: replyText.trim(), status: 'pending_approval' })
          .eq('id', recoveryId);

        const { data: attempt } = await supabase
          .from('recovery_attempts')
          .select('email, subject_line, business_name')
          .eq('id', recoveryId)
          .single();

        await fetch(`https://api.telegram.org/bot${RECOVERY_TG_BOT_TOKEN}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            text: `✏️ <b>EDITED</b> – ${attempt?.business_name || ''}\n\n<b>Subject:</b> ${attempt?.subject_line}\n\n${replyText.trim()}`,
            parse_mode: 'HTML',
            reply_markup: {
              inline_keyboard: [
                [
                  { text: '✅ Send', callback_data: `ra:${recoveryId}` },
                  { text: '✏️ Edit', callback_data: `re:${recoveryId}` },
                  { text: '⏭️ Skip', callback_data: `rs:${recoveryId}` },
                ],
              ],
            },
          }),
        });
      }

      return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json' } });
    }

    // ── Process scheduled recoveries (called by cron) ──
    if (body.process_scheduled) {
      // Atomically claim rows to prevent race conditions
      const { data: claimed } = await supabase.rpc('claim_scheduled_recoveries', { max_rows: 3 });

      let ready = claimed;
      if (!ready || ready.length === 0) {
        // Fallback if RPC not available
        const { data: fallbackReady } = await supabase
          .from('recovery_attempts')
          .select('id, customer_id')
          .eq('status', 'scheduled')
          .lte('scheduled_at', new Date().toISOString())
          .limit(3);

        if (fallbackReady && fallbackReady.length > 0) {
          await supabase
            .from('recovery_attempts')
            .update({ status: 'processing' })
            .in('id', fallbackReady.map((r: any) => r.id));
          ready = fallbackReady;
        }
      }

      if (!ready || ready.length === 0) {
        return new Response(JSON.stringify({ ok: true, processed: 0 }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }

      for (const row of ready) {
        // Re-check: still cancelled?
        const { data: currentSub } = await supabase
          .from('stripe_subscriptions')
          .select('cancel_at_period_end, status')
          .eq('customer_id', row.customer_id)
          .maybeSingle();

        if (currentSub && !currentSub.cancel_at_period_end && currentSub.status === 'active') {
          await supabase.from('recovery_attempts').update({ status: 'resubscribed' }).eq('id', row.id);
          continue;
        }

        const customerData = await gatherCustomerData(row.customer_id);

        if (!customerData || !customerData.email) {
          await supabase.from('recovery_attempts').update({ status: 'no_data' }).eq('id', row.id);
          continue;
        }

        const strategy = await generateRecoveryStrategy(customerData);

        await supabase.from('recovery_attempts').update({
          email: customerData.email,
          business_name: customerData.business_name,
          engagement_level: strategy.engagement_level,
          recovery_strategy: strategy.recovery_strategy,
          discount_suggestion: strategy.discount_suggestion,
          likely_reason: strategy.likely_reason,
          subject_line: strategy.subject_line,
          email_body: strategy.email_body,
          customer_data: customerData,
          status: strategy.recovery_strategy === 'let_go' ? 'let_go' : 'pending_approval',
        }).eq('id', row.id);

        if (strategy.recovery_strategy === 'let_go') {
          await fetch(`https://api.telegram.org/bot${RECOVERY_TG_BOT_TOKEN}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: RECOVERY_TG_CHAT_ID,
              text: `👋 <b>LET GO</b>\n\n${customerData.business_name} (${customerData.email})\n${strategy.likely_reason}`,
              parse_mode: 'HTML',
            }),
          });
        } else {
          await sendRecoveryForApproval(customerData, strategy, row.id);
        }
      }

      return new Response(JSON.stringify({ ok: true, processed: ready.length }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // ── New cancellation trigger ──
    const { customer_id } = body;

    if (!customer_id) {
      return new Response(JSON.stringify({ error: 'customer_id required' }), {
        status: 400, headers: { 'Content-Type': 'application/json' },
      });
    }

    // Dedup
    const { data: existing } = await supabase
      .from('recovery_attempts')
      .select('id')
      .eq('customer_id', customer_id)
      .gte('created_at', new Date(Date.now() - DEDUP_DAYS * 24 * 3600 * 1000).toISOString())
      .maybeSingle();

    if (existing) {
      return new Response(JSON.stringify({ success: true, action: 'already_exists' }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Rate limit
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const { count: todayCount } = await supabase
      .from('recovery_attempts')
      .select('id', { count: 'exact', head: true })
      .gte('created_at', todayStart.toISOString());

    if ((todayCount || 0) >= MAX_PER_DAY) {
      await fetch(`https://api.telegram.org/bot${RECOVERY_TG_BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: RECOVERY_TG_CHAT_ID,
          text: `⚠️ Recovery rate limit (${MAX_PER_DAY}/day). Skipped: ${customer_id}`,
        }),
      });
      return new Response(JSON.stringify({ success: true, action: 'rate_limited' }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Schedule
    const scheduledAt = new Date(Date.now() + DELAY_MINUTES * 60 * 1000).toISOString();
    await supabase.from('recovery_attempts').insert({
      customer_id,
      status: 'scheduled',
      scheduled_at: scheduledAt,
    });

    console.log(`🔄 Recovery scheduled for ${customer_id} at ${scheduledAt}`);

    return new Response(
      JSON.stringify({ success: true, action: 'scheduled', customer_id, scheduled_at: scheduledAt }),
      { headers: { 'Content-Type': 'application/json' } }
    );

  } catch (e: any) {
    console.error('Recovery agent error:', e);
    return new Response(JSON.stringify({ error: String(e) }), { status: 500 });
  }
});
