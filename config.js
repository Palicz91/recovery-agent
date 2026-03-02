// config.js - All customizable settings for the recovery agent
// Edit this file to match your SaaS product, database schema, and preferences.

export const CONFIG = {
  // ── Your product ──
  product: {
    name: 'YourSaaS',
    description: 'Brief description of what your product does',
    founderName: 'Your Name',
  },

  // ── Email settings ──
  email: {
    from: 'Your Name <hello@yourdomain.com>',
    replyTo: 'hello@yourdomain.com',
  },

  // ── AI model ──
  ai: {
    model: 'gemini-2.5-flash',           // gemini-2.0-flash | gemini-2.5-flash | gemini-3.1-pro-preview
    maxTokens: 8192,
    temperature: 0.8,
  },

  // ── Recovery timing & limits ──
  recovery: {
    delayMinutes: 120,                    // Wait before processing (lets users change their mind)
    dedupDays: 30,                        // One recovery attempt per customer per N days
    maxPerDay: 5,                         // Rate limit: max recovery attempts per day
    cronIntervalMinutes: 10,              // How often the cron checks for ready recoveries
  },

  // ── Engagement thresholds ──
  // Customize these based on your product's usage patterns
  engagement: {
    highThreshold: 50,                    // Usage count above this = high engagement
    mediumThreshold: 10,                  // Usage count above this = medium engagement
    // Below medium = low, zero = never_started
  },

  // ── Database table/column mapping ──
  // Map to YOUR Supabase tables and columns
  tables: {
    // Where Stripe subscription data lives
    subscriptions: {
      table: 'stripe_subscriptions',
      customerId: 'customer_id',
      userId: 'user_id',
      email: 'email',
      status: 'status',
      cancelAtPeriodEnd: 'cancel_at_period_end',
      priceAmount: 'price_amount',        // in cents
      priceCurrency: 'price_currency',
      billingInterval: 'billing_interval',
      periodStart: 'current_period_start',
      createdAt: 'created_at',
    },

    // Where user/account data lives (for language, name)
    users: {
      table: 'free_trials',              // or 'users', 'accounts', etc.
      userId: 'user_id',
      email: 'email',
      language: 'language',
      name: 'name',
      businessName: 'business_name',
    },

    // Where business/org profile data lives (optional, set to null if not applicable)
    businessProfiles: {
      table: 'business_profiles',
      userId: 'user_id',
      businessName: 'business_name',
      businessType: 'business_type',
      country: 'country',
      primaryGoal: 'primary_goal',
      onboardingCompleted: 'completed_onboarding',
      // Add any feature flags you track
      featureFlags: ['whatsapp_enabled', 'wallet_enabled'],
      primaryFilter: { column: 'is_primary', value: true },
    },

    // Where usage/activity data lives
    // This is the table that tracks your product's core usage metric
    usage: {
      // Parent table (e.g. projects, workspaces, campaigns)
      parentTable: 'wheel_projects',
      parentUserId: 'user_id',
      parentIdColumn: 'id',

      // Child table (e.g. events, actions, transactions)
      childTable: 'reward_codes',
      childParentId: 'wheel_project_id',
      childCreatedAt: 'created_at',

      // Columns to aggregate for usage stats
      // Each entry: { column, type, alias }
      // type: 'count' | 'count_distinct' | 'count_truthy' | 'count_not_null'
      metrics: [
        { column: '*', type: 'count', alias: 'total_actions' },
        { column: 'user_email', type: 'count_distinct', alias: 'unique_users' },
        { column: 'redeemed', type: 'count_truthy', alias: 'total_redeemed' },
        { column: 'review_clicked_at', type: 'count_not_null', alias: 'total_review_clicks' },
        { column: 'wallet_pass_installed', type: 'count_truthy', alias: 'wallet_installs' },
      ],
    },

    // Recovery attempts table (created by setup.sql)
    recoveryAttempts: 'recovery_attempts',
  },
};
