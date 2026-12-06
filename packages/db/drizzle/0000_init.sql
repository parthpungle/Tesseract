CREATE TYPE "public"."action_status" AS ENUM('pending', 'pending_approval', 'approved', 'executing', 'success', 'failed', 'rejected', 'expired', 'rolled_back', 'dry_run');--> statement-breakpoint
CREATE TYPE "public"."action_type" AS ENUM('stop_instance', 'cap_instances', 'delete_disk', 'label_resource');--> statement-breakpoint
CREATE TYPE "public"."actor_type" AS ENUM('system', 'user', 'slack', 'teams');--> statement-breakpoint
CREATE TYPE "public"."anomaly_feedback" AS ENUM('confirmed', 'not_an_issue');--> statement-breakpoint
CREATE TYPE "public"."anomaly_type" AS ENUM('idle_instance', 'runaway_function', 'unused_volume', 'untagged_resource', 'traffic_spike', 'cost_spike', 'usage_anomaly');--> statement-breakpoint
CREATE TYPE "public"."cloud_provider" AS ENUM('gcp', 'aws', 'azure');--> statement-breakpoint
CREATE TYPE "public"."cost_classification" AS ENUM('CRITICAL_WASTE', 'NECESSARY_EXPENSE', 'EFFICIENT', 'IGNORABLE');--> statement-breakpoint
CREATE TYPE "public"."member_role" AS ENUM('viewer', 'approver', 'admin');--> statement-breakpoint
CREATE TYPE "public"."notification_kind" AS ENUM('slack', 'teams', 'email');--> statement-breakpoint
CREATE TYPE "public"."resource_type" AS ENUM('compute', 'cloud_function', 'disk', 'gcs', 'cloud_sql');--> statement-breakpoint
CREATE TYPE "public"."severity" AS ENUM('low', 'medium', 'high', 'critical');--> statement-breakpoint
CREATE TYPE "public"."simulation_trigger" AS ENUM('auto', 'manual');--> statement-breakpoint
CREATE TYPE "public"."workload_profile" AS ENUM('idle', 'stable', 'high_load', 'spiky');--> statement-breakpoint
CREATE TABLE "action_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"action_id" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"from_status" "action_status",
	"to_status" "action_status" NOT NULL,
	"actor_type" "actor_type" NOT NULL,
	"actor_user_id" uuid,
	"note" text
);
--> statement-breakpoint
CREATE TABLE "actions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"anomaly_id" uuid,
	"resource_id" uuid NOT NULL,
	"action_type" "action_type" NOT NULL,
	"status" "action_status" DEFAULT 'pending' NOT NULL,
	"policy_reason" text,
	"reversible" boolean NOT NULL,
	"cost_before_hourly" double precision,
	"cost_after_hourly" double precision,
	"savings_hourly" double precision,
	"savings_monthly_projected" double precision,
	"state_before" jsonb,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"dry_run" boolean DEFAULT false NOT NULL,
	"idempotency_key" text,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	"decided_by" uuid,
	"executed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "anomalies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"resource_id" uuid NOT NULL,
	"anomaly_type" "anomaly_type" NOT NULL,
	"severity" "severity" DEFAULT 'medium' NOT NULL,
	"score" double precision NOT NULL,
	"metric_snapshot" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"description" text,
	"explanation" jsonb,
	"detected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved" boolean DEFAULT false NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved_by" text,
	"feedback" "anomaly_feedback"
);
--> statement-breakpoint
CREATE TABLE "budgets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"name" text NOT NULL,
	"resource_type" "resource_type",
	"monthly_limit" double precision NOT NULL,
	"alert_thresholds" integer[] DEFAULT ARRAY[50, 80, 100] NOT NULL,
	"current_spend" double precision DEFAULT 0 NOT NULL,
	"alerts_sent" integer[] DEFAULT ARRAY[]::integer[] NOT NULL,
	"last_checked" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cloud_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"provider" "cloud_provider" NOT NULL,
	"external_id" text NOT NULL,
	"display_name" text NOT NULL,
	"default_region" text,
	"credentials_ref" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cost_samples" (
	"time" timestamp with time zone NOT NULL,
	"org_id" uuid NOT NULL,
	"cloud_account_id" uuid,
	"service" text NOT NULL,
	"resource_id" uuid,
	"cost" double precision NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"resource_count" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "memberships" (
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" "member_role" DEFAULT 'viewer' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memberships_org_id_user_id_pk" PRIMARY KEY("org_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "metrics" (
	"time" timestamp with time zone NOT NULL,
	"org_id" uuid NOT NULL,
	"resource_id" uuid NOT NULL,
	"metric_name" text NOT NULL,
	"value" double precision NOT NULL,
	"unit" text
);
--> statement-breakpoint
CREATE TABLE "notification_channels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"kind" "notification_kind" NOT NULL,
	"target" text NOT NULL,
	"credentials_ref" text,
	"min_severity" "severity" DEFAULT 'medium' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "organizations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organizations_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"protected_tags" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"auto_approve_actions" "action_type"[] DEFAULT ARRAY[]::action_type[] NOT NULL,
	"min_auto_confidence" double precision DEFAULT 0.9 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "resources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"cloud_account_id" uuid,
	"external_id" text NOT NULL,
	"resource_type" "resource_type" NOT NULL,
	"name" text,
	"status" text,
	"region" text,
	"tags" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"hourly_cost" double precision DEFAULT 0 NOT NULL,
	"instance_type" text,
	"workload_profile" "workload_profile",
	"classification" "cost_classification",
	"predicted_usage" jsonb,
	"cost_contribution" double precision,
	"efficiency_score" double precision,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"first_seen" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "simulation_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"scenario" text NOT NULL,
	"resource_external_id" text NOT NULL,
	"resource_name" text,
	"injected_points" integer DEFAULT 0 NOT NULL,
	"cloud_action_taken" boolean DEFAULT false NOT NULL,
	"description" text NOT NULL,
	"triggered_by" "simulation_trigger" DEFAULT 'auto' NOT NULL,
	"triggered_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"auth_subject" text,
	"email" text NOT NULL,
	"name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_auth_subject_unique" UNIQUE("auth_subject"),
	CONSTRAINT "users_email_unique" UNIQUE("email")
);
--> statement-breakpoint
ALTER TABLE "action_events" ADD CONSTRAINT "action_events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "action_events" ADD CONSTRAINT "action_events_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "action_events" ADD CONSTRAINT "action_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_anomaly_id_anomalies_id_fk" FOREIGN KEY ("anomaly_id") REFERENCES "public"."anomalies"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_resource_id_resources_id_fk" FOREIGN KEY ("resource_id") REFERENCES "public"."resources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anomalies" ADD CONSTRAINT "anomalies_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anomalies" ADD CONSTRAINT "anomalies_resource_id_resources_id_fk" FOREIGN KEY ("resource_id") REFERENCES "public"."resources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cloud_accounts" ADD CONSTRAINT "cloud_accounts_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_channels" ADD CONSTRAINT "notification_channels_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policies" ADD CONSTRAINT "policies_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resources" ADD CONSTRAINT "resources_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resources" ADD CONSTRAINT "resources_cloud_account_id_cloud_accounts_id_fk" FOREIGN KEY ("cloud_account_id") REFERENCES "public"."cloud_accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "simulation_events" ADD CONSTRAINT "simulation_events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "action_events_action_idx" ON "action_events" USING btree ("action_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "actions_org_idempotency_uq" ON "actions" USING btree ("org_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "actions_org_requested_idx" ON "actions" USING btree ("org_id","requested_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "actions_org_pending_idx" ON "actions" USING btree ("org_id") WHERE "actions"."status" = 'pending_approval';--> statement-breakpoint
CREATE INDEX "actions_resource_idx" ON "actions" USING btree ("resource_id");--> statement-breakpoint
CREATE INDEX "anomalies_org_detected_idx" ON "anomalies" USING btree ("org_id","detected_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "anomalies_org_open_idx" ON "anomalies" USING btree ("org_id","severity") WHERE "anomalies"."resolved" = false;--> statement-breakpoint
CREATE INDEX "anomalies_resource_idx" ON "anomalies" USING btree ("resource_id");--> statement-breakpoint
CREATE INDEX "budgets_org_idx" ON "budgets" USING btree ("org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "cloud_accounts_org_provider_ext_uq" ON "cloud_accounts" USING btree ("org_id","provider","external_id");--> statement-breakpoint
CREATE INDEX "cost_samples_org_service_time_idx" ON "cost_samples" USING btree ("org_id","service","time" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "cost_samples_org_resource_time_idx" ON "cost_samples" USING btree ("org_id","resource_id","time" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "metrics_org_resource_metric_time_idx" ON "metrics" USING btree ("org_id","resource_id","metric_name","time" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "metrics_time_idx" ON "metrics" USING btree ("time" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "notification_channels_org_idx" ON "notification_channels" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "policies_org_idx" ON "policies" USING btree ("org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "resources_org_external_uq" ON "resources" USING btree ("org_id","external_id");--> statement-breakpoint
CREATE INDEX "resources_org_type_idx" ON "resources" USING btree ("org_id","resource_type");--> statement-breakpoint
CREATE INDEX "resources_org_classification_idx" ON "resources" USING btree ("org_id","classification");--> statement-breakpoint
CREATE INDEX "simulation_events_org_time_idx" ON "simulation_events" USING btree ("org_id","triggered_at" DESC NULLS LAST);