# Recovery Agent

AI-powered subscription cancellation recovery for SaaS. When a customer cancels, this agent gathers their usage data, uses Gemini AI to draft a personalized win-back email, sends it to Telegram for your approval, then delivers it via Resend.

Built for Supabase Edge Functions + Stripe + Telegram + Resend + Google Gemini.

## How it works

```
Customer cancels → Stripe webhook fires
    ↓
Recovery agent schedules processing (2 hour delay)
    ↓
After 2 hours: checks if still cancelled
    ↓
If yes → gathers usage data from your database
    ↓
Gemini AI analyzes usage, picks strategy, drafts email
    ↓
Sends to Telegram with Send / Edit / Skip buttons
    ↓
You tap Send → email goes out via Resend
```

The 2-hour delay prevents sending recovery emails to customers who cancel and immediately resubscribe. The agent re-checks subscription status before processing.

## Features

- AI-drafted personalized emails based on actual usage data
- 4 strategies: discount offer, value reminder, setup help, or let go
- Telegram approval with inline buttons (Send / Edit / Skip / Retry)
- Edit flow: tap Edit, reply with your version, get new Send button
- 2-hour delay with resubscribe detection
- Dedup: one recovery per customer per 30 days
- Rate limit: max 5 recoveries per day
- Race condition protection with atomic row claiming
- Multi-language support

## Stack

| Component | Service |
|-----------|---------|
| Runtime | Supabase Edge Functions (Deno) |
| Database | Supabase (Postgres) |
| Payments | Stripe (webhooks) |
| AI | Google Gemini API |
| Email | Resend |
| Approval | Telegram Bot |
| Scheduling | pg_cron + pg_net |

## Setup

### 1. Create Telegram bot

- Open [@BotFather](https://t.me/botfather) in Telegram
- `/newbot` → name it something like "Recovery Agent"
- Save the bot token

### 2. Get Telegram chat ID

- Send any message to your new bot
- Visit: `https://api.telegram.org/bot<TOKEN>/getUpdates`
- Find the `chat.id` in the response

### 3. Set Telegram webhook

Point Telegram callbacks to your recovery agent:

```bash
curl -X POST "https://api.telegram.org/bot<TOKEN>/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{"url": "https://<PROJECT>.supabase.co/functions/v1/recovery-agent"}'
```

### 4. Set Supabase secrets

```bash
supabase secrets set RECOVERY_TG_BOT_TOKEN=<bot token>
supabase secrets set RECOVERY_TG_CHAT_ID=<chat id>
supabase secrets set GOOGLE_GEMINI_API_KEY=<gemini api key>
supabase secrets set RESEND_API_KEY=<resend api key>

# Optional overrides (defaults shown):
supabase secrets set PRODUCT_NAME=YourSaaS
supabase secrets set FOUNDER_NAME=YourName
supabase secrets set FROM_EMAIL="Your Name <hello@yourdomain.com>"
supabase secrets set REPLY_TO_EMAIL=hello@yourdomain.com
supabase secrets set AI_MODEL=gemini-2.5-flash
supabase secrets set RECOVERY_DELAY_MINUTES=120
supabase secrets set RECOVERY_DEDUP_DAYS=30
supabase secrets set RECOVERY_MAX_PER_DAY=5
```

### 5. Run database migration

Execute `setup.sql` in your Supabase SQL editor. This creates:
- `recovery_attempts` table
- `claim_scheduled_recoveries` function
- Uncomment and fill in the cron job at the bottom

### 6. Set up cron job

Uncomment the cron section in `setup.sql` and replace:
- `YOUR_PROJECT_REF` with your Supabase project ref
- `YOUR_SERVICE_ROLE_KEY` with your service role key

### 7. Update Stripe webhook

Add the code from `stripe-webhook-snippet.ts` to your existing Stripe webhook handler.

Make sure these events are enabled in Stripe Dashboard → Webhooks:
- `customer.subscription.updated`
- `customer.subscription.deleted`

### 8. Deploy

```bash
supabase functions deploy recovery-agent --no-verify-jwt
```

`--no-verify-jwt` because Telegram callbacks don't carry Supabase JWTs.

## Customization

### Database schema

The agent queries your database for customer usage data. Edit `gatherCustomerData()` in `index.ts` to match your tables.

Out of the box it expects:
- `stripe_subscriptions` - Stripe subscription data with `customer_id`, `user_id`, `email`
- A user/account table (default: `free_trials`) with `language`, `business_name`
- A business profile table (optional) with feature flags
- Usage tables (parent + child pattern, like projects → events)

### AI prompt

Edit `buildRecoveryPrompt()` to match your product. The prompt quality directly affects email quality. Add few-shot examples specific to your product for best results.

### Strategy logic

Edit the `<strategy_logic>` section in the prompt to define when to offer discounts, send value reminders, offer setup help, or let customers go.

## Cost

~$0.02-0.05 per cancellation (one Gemini API call). With 5 cancellations per day, that's ~$3-8/month.

## Testing

Trigger manually:

```bash
curl -X POST "https://<PROJECT>.supabase.co/functions/v1/recovery-agent" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <SERVICE_ROLE_KEY>" \
  -d '{"customer_id": "cus_xxxxx"}'
```

This creates a scheduled row. To process immediately:

```sql
update recovery_attempts set scheduled_at = now() - interval '1 minute' where status = 'scheduled';
```

The cron will pick it up within 10 minutes.

## Status flow

```
scheduled → processing → pending_approval → sent
                                          → send_failed (retry available)
                                          → skipped
                                          → editing → pending_approval
                       → let_go
                       → no_data
                       → resubscribed (customer came back during delay)
```

## License

MIT
