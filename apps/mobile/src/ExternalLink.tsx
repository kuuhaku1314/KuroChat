import { Browser } from "@capacitor/browser";
import { Capacitor } from "@capacitor/core";
import type { ReactNode } from "react";

async function openLink(url: string) {
  const dest = new URL(url);
  if (Capacitor.isNativePlatform()) await Browser.open({ url: dest.href });
  else window.open(dest.href, "_blank", "noopener,noreferrer");
}

export function ExternalLink({ href, children, className, title }: {
  href?: string; children: ReactNode; className?: string; title?: string;
}) {
  return href && /^https?:\/\//i.test(href)
    ? <a href={href} className={className} title={title} aria-label={className === "source-pointer" ? title : undefined}
      rel="noopener noreferrer" onClick={(event) => {
        event.preventDefault();
        void openLink(href).catch(() => undefined);
      }}>{children}</a>
    : <span>{children}</span>;
}
