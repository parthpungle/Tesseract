/** Sign-in, OIDC callback, invite acceptance and first-organization setup. */
import { zodResolver } from "@hookform/resolvers/zod";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import {
  ApiError,
  getGetMeQueryKey,
  useAcceptInvite,
  useCreateOrganization,
} from "@tesseract/api-client";
import { Box, Building2, Loader2, LogIn, MailCheck } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ErrorPanel } from "@/components/ui/feedback";
import { Field, Input } from "@/components/ui/form";
import { queryClient } from "@/lib/api";
import { completeOidcSignIn, signInDev, signInOidc, signOut, useAuth } from "@/lib/auth";
import { AUTH_MODE } from "@/lib/env";
import { useOrg } from "@/lib/org";
import { safeRedirect } from "@/router";

const INVITE_KEY = "tesseract.pending-invite";

function AuthLayout({
  title,
  description,
  children,
}: {
  title: string;
  description?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="grid min-h-dvh place-items-center bg-background px-4 py-10">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex items-center gap-2">
          <div className="grid size-8 place-items-center rounded-md bg-accent text-accent-foreground">
            <Box className="size-4" aria-hidden />
          </div>
          <span className="text-base font-semibold tracking-tight">Tesseract</span>
        </div>
        <Card className="p-6">
          <h1 className="text-lg">{title}</h1>
          {description ? <p className="mt-1 text-sm text-muted-foreground">{description}</p> : null}
          <div className="mt-5">{children}</div>
        </Card>
      </div>
    </div>
  );
}

// ─── Sign in ──────────────────────────────────────────────────────────────────

const SignInForm = z.object({
  email: z.email("Enter an email address"),
  name: z.string().max(200).optional(),
});

export function SignInPage() {
  const { redirect } = useSearch({ from: "/sign-in" });
  const navigate = useNavigate();
  const notice = useAuth((s) => s.notice);
  const [error, setError] = useState<string | null>(null);
  const form = useForm<z.infer<typeof SignInForm>>({ resolver: zodResolver(SignInForm) });
  const target = sessionStorage.getItem(INVITE_KEY) ? "/invite" : safeRedirect(redirect);

  const submit = form.handleSubmit(async ({ email, name }) => {
    setError(null);
    try {
      await signInDev(email, name || undefined);
      await navigate({ href: target, replace: true });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Sign-in failed");
    }
  });

  return (
    <AuthLayout
      title="Sign in"
      description={
        AUTH_MODE === "dev"
          ? "Development sign-in: any email works. Production uses your identity provider."
          : "Cloud cost anomalies, explained and fixed."
      }
    >
      {notice ? (
        <p className="mb-4 rounded-md bg-warning-soft px-3 py-2 text-sm text-warning" role="status">
          {notice}
        </p>
      ) : null}
      {AUTH_MODE === "oidc" ? (
        <Button className="w-full" size="lg" onClick={() => void signInOidc(target)}>
          <LogIn /> Continue with single sign-on
        </Button>
      ) : (
        <form onSubmit={submit} className="grid gap-4" noValidate>
          <Field label="Work email" htmlFor="email" error={form.formState.errors.email?.message}>
            <Input
              id="email"
              type="email"
              autoComplete="email"
              autoFocus
              aria-invalid={Boolean(form.formState.errors.email)}
              {...form.register("email")}
            />
          </Field>
          <Field label="Name" htmlFor="name" hint="Optional, shown to your team.">
            <Input id="name" autoComplete="name" {...form.register("name")} />
          </Field>
          {error ? (
            <p className="text-sm text-danger" role="alert">
              {error}
            </p>
          ) : null}
          <Button type="submit" size="lg" loading={form.formState.isSubmitting}>
            Sign in
          </Button>
        </form>
      )}
    </AuthLayout>
  );
}

export function OidcCallbackPage() {
  const navigate = useNavigate();
  const [error, setError] = useState<unknown>(null);
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return; // StrictMode runs effects twice; the code is single-use.
    started.current = true;
    completeOidcSignIn().then(
      (to) => navigate({ href: safeRedirect(to), replace: true }),
      setError,
    );
  }, [navigate]);
  return (
    <AuthLayout title={error ? "Sign-in failed" : "Signing you in…"}>
      {error ? (
        <>
          <ErrorPanel error={error} className="m-0" />
          <Button asChild variant="outline" className="mt-4 w-full">
            <Link to="/sign-in">Try again</Link>
          </Button>
        </>
      ) : (
        <Loader2
          className="mx-auto size-5 animate-spin text-muted-foreground"
          aria-label="Loading"
        />
      )}
    </AuthLayout>
  );
}

// ─── Invite ───────────────────────────────────────────────────────────────────

/** Invite links carry the token in the fragment: /invite#token=… */
export function InvitePage() {
  const navigate = useNavigate();
  const status = useAuth((s) => s.status);
  const user = useAuth((s) => s.user);
  const [token] = useState(() => {
    const fromHash = new URLSearchParams(window.location.hash.slice(1)).get("token");
    if (fromHash) {
      sessionStorage.setItem(INVITE_KEY, fromHash);
      history.replaceState(null, "", "/invite");
    }
    return fromHash ?? sessionStorage.getItem(INVITE_KEY);
  });
  const accept = useAcceptInvite({
    mutation: {
      meta: { silent: true },
      onSuccess: async (org) => {
        sessionStorage.removeItem(INVITE_KEY);
        useOrg.getState().setOrgId(org.id);
        await queryClient.invalidateQueries({ queryKey: getGetMeQueryKey(), refetchType: "all" });
        await navigate({ to: "/", replace: true });
      },
    },
  });

  if (!token) {
    return (
      <AuthLayout
        title="Invite link incomplete"
        description="Ask your admin to send the link again."
      >
        <Button asChild variant="outline" className="w-full">
          <Link to="/">Go to Tesseract</Link>
        </Button>
      </AuthLayout>
    );
  }

  if (status !== "signed-in") {
    return (
      <AuthLayout
        title="You've been invited"
        description="Sign in with the email address the invite was sent to."
      >
        <Button asChild className="w-full" size="lg">
          <Link to="/sign-in" search={{ redirect: "/invite" }}>
            <LogIn /> Sign in to accept
          </Link>
        </Button>
      </AuthLayout>
    );
  }

  const err = accept.error instanceof ApiError ? accept.error : null;
  return (
    <AuthLayout
      title="Join the organization"
      description={
        <>
          Signed in as <span className="font-medium text-foreground">{user?.email}</span>.
        </>
      }
    >
      {err ? (
        <p className="mb-4 rounded-md bg-danger-soft px-3 py-2 text-sm text-danger" role="alert">
          {err.message}
        </p>
      ) : null}
      <div className="grid gap-2">
        <Button
          size="lg"
          loading={accept.isPending}
          onClick={() => accept.mutate({ data: { token } })}
        >
          <MailCheck /> Accept invite
        </Button>
        {err?.status === 403 ? (
          <Button variant="outline" onClick={() => void signOut()}>
            Sign in with a different email
          </Button>
        ) : null}
        {err && err.status !== 403 ? (
          <Button
            variant="ghost"
            onClick={() => {
              sessionStorage.removeItem(INVITE_KEY);
              void navigate({ to: "/" });
            }}
          >
            Continue without joining
          </Button>
        ) : null}
      </div>
    </AuthLayout>
  );
}

// ─── Onboarding ───────────────────────────────────────────────────────────────

const OrgForm = z.object({ name: z.string().trim().min(1, "Name your organization").max(200) });

export function OnboardingPage() {
  const navigate = useNavigate();
  const form = useForm<z.infer<typeof OrgForm>>({ resolver: zodResolver(OrgForm) });
  const create = useCreateOrganization({
    mutation: {
      onSuccess: async (org) => {
        useOrg.getState().setOrgId(org.id);
        await queryClient.invalidateQueries({ queryKey: getGetMeQueryKey(), refetchType: "all" });
        await navigate({ to: "/", replace: true });
      },
    },
  });
  return (
    <AuthLayout
      title="Create an organization"
      description="Organizations hold your cloud accounts, budgets and team. You'll be its admin. Joining an existing one? Open the invite link your admin sent."
    >
      <form
        onSubmit={form.handleSubmit((data) => create.mutate({ data }))}
        className="grid gap-4"
        noValidate
      >
        <Field
          label="Organization name"
          htmlFor="org-name"
          error={form.formState.errors.name?.message}
        >
          <Input
            id="org-name"
            placeholder="Acme Platform Team"
            autoFocus
            aria-invalid={Boolean(form.formState.errors.name)}
            {...form.register("name")}
          />
        </Field>
        <Button type="submit" size="lg" loading={create.isPending}>
          <Building2 /> Create organization
        </Button>
        <p className="text-xs text-muted-foreground">
          A demo cloud project with sample resources is added automatically, so you can explore
          right away.
        </p>
        <Button type="button" variant="ghost" onClick={() => void signOut()}>
          Sign out
        </Button>
      </form>
    </AuthLayout>
  );
}
