/** Modal dialog and right-side sheet, both on Radix Dialog. */
import { X } from "lucide-react";
import { Dialog as D } from "radix-ui";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export const Dialog = D.Root;
export const DialogTrigger = D.Trigger;
export const DialogClose = D.Close;

/** Dialogs stack above sheets (a confirm opened from a detail panel dims it too). */
function Overlay({ className }: { className?: string }) {
  return <D.Overlay className={cn("fixed inset-0 z-40 bg-black/40 animate-fade-in", className)} />;
}

export function DialogContent({
  title,
  description,
  children,
  className,
  footer,
}: {
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  className?: string;
}) {
  return (
    <D.Portal>
      <Overlay className="z-[60]" />
      <D.Content
        className={cn(
          "fixed left-1/2 top-1/2 z-[60] grid outline-none max-h-[90vh] w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 gap-4 overflow-y-auto rounded-lg border border-border bg-surface p-5 animate-fade-in",
          className,
        )}
      >
        <div className="pr-6">
          <D.Title className="text-base font-semibold">{title}</D.Title>
          {description ? (
            <D.Description className="mt-1 text-sm text-muted-foreground">
              {description}
            </D.Description>
          ) : (
            <D.Description className="sr-only">{title}</D.Description>
          )}
        </div>
        {children}
        {footer ? <div className="flex justify-end gap-2">{footer}</div> : null}
        <CloseButton />
      </D.Content>
    </D.Portal>
  );
}

function CloseButton() {
  return (
    <D.Close
      className="absolute right-3 top-3 rounded-sm p-1 text-muted-foreground hover:bg-surface-muted hover:text-foreground"
      aria-label="Close"
    >
      <X className="size-4" />
    </D.Close>
  );
}

/** Detail panel sliding in from the right; the list behind keeps its context. */
export function Sheet({
  open,
  onOpenChange,
  title,
  description,
  children,
  className,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <D.Root open={open} onOpenChange={onOpenChange}>
      <D.Portal>
        <Overlay />
        <D.Content
          className={cn(
            "fixed inset-y-0 right-0 z-50 flex outline-none w-full max-w-xl flex-col border-l border-border bg-surface animate-slide-in-right",
            className,
          )}
        >
          <div className="border-b border-border px-5 py-4 pr-12">
            <D.Title className="text-base font-semibold">{title}</D.Title>
            <D.Description
              className={description ? "mt-1 text-sm text-muted-foreground" : "sr-only"}
            >
              {description ?? title}
            </D.Description>
          </div>
          <div className="flex-1 overflow-y-auto px-5 py-4">{children}</div>
          <CloseButton />
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}
