// stripe-webhook-snippet.ts
//
// Add this to your existing Stripe webhook handler to trigger the recovery agent
// when a customer cancels their subscription.
//
// Insert this AFTER your subscription sync logic, inside the event handler.

// ── Helper: trigger recovery agent (fire-and-forget) ──

async function triggerRecoveryAgent(customerId: string) {
  try {
    const res = await fetch(
      `${Deno.env.get('SUPABASE_URL')}/functions/v1/recovery-agent`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}`,
        },
        body: JSON.stringify({ customer_id: customerId }),
      }
    );
    console.log(`Recovery agent response: ${res.status}`);
  } catch (err) {
    console.error('Recovery agent call failed:', err);
  }
}

// ── Add these blocks inside your webhook's event handler ──

// Detect "cancel at period end" (user clicked cancel, subscription still active until period end)
if (event.type === 'customer.subscription.updated') {
  const subscription = event.data.object;
  if (subscription.cancel_at_period_end === true) {
    EdgeRuntime.waitUntil(triggerRecoveryAgent(customerId));
  }
}

// Detect full deletion (subscription ended)
if (event.type === 'customer.subscription.deleted') {
  // Dedup: check if recovery was already triggered during cancel_at_period_end
  const { data: existingAttempt } = await supabase
    .from('recovery_attempts')
    .select('id')
    .eq('customer_id', customerId)
    .gte('created_at', new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString())
    .maybeSingle();

  if (!existingAttempt) {
    EdgeRuntime.waitUntil(triggerRecoveryAgent(customerId));
  }
}

// Make sure these events are enabled in Stripe Dashboard → Webhooks:
// - customer.subscription.updated
// - customer.subscription.deleted
