import { Browser } from "@capacitor/browser";
import { Capacitor } from "@capacitor/core";
import type { ReactNode } from "react";
import { publicUrl } from "@kuroneko/protocol/public-url";

export function ExternalLink({ href, children, className, title }: {
  href?: string; children: ReactNode; className?: string; title?: string;
}) {
  const url = href && publicUrl(href, { keepHash: true, maxLength: 4096 });
  return url
    ? <a href={url} className={className} title={title} target="_blank"
      rel="noopener noreferrer" onClick={(event) => {
        if (!Capacitor.isNativePlatform()) return;
        event.preventDefault();
        void Browser.open({ url }).catch(() => undefined);
      }}>{children}</a>
    : <span>{children}</span>;
}
