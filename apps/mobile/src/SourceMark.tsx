import { Github } from "lucide-react";

export function SourceMark({ site, className }: { site: string; className: string }) {
  const github = /^(?:github|(?:www\.)?github\.com)$/i.test(site);
  return <span className={className} aria-hidden="true">
    {github ? <Github size="1em" strokeWidth={2} /> : Array.from(site)[0]?.toUpperCase()}
  </span>;
}
