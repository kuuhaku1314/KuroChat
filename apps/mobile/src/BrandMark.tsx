export function BrandMark({ size = "md", small = false }: { size?: "xs" | "sm" | "md" | "lg"; small?: boolean }) {
  const resolved = small ? "sm" : size;
  return (
    <span aria-hidden="true" className={`brand-mark brand-${resolved}`}>
      <svg viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg" className="brand-svg">
        {/* Soft curled tail */}
        <path
          d="M19.5 47.5C13.8 47.5 10.5 43.2 11.4 37.8C12 34.4 14.9 32.5 17.5 33.4"
          stroke="var(--cat-fur)"
          strokeWidth="4.6"
          strokeLinecap="round"
        />
        {/* Sitting cat body */}
        <path
          d="M21.5 52C18.2 52 16 49.4 16.5 45.6C17.2 40.3 20.4 36.2 26 35.2H39C43.5 36 46 39.8 46 45.2V49.2C46 51 44.5 52 42.7 52H40.5C39 52 38 50.9 38 49.5V48H35.2V49.5C35.2 50.9 34.1 52 32.6 52H21.5Z"
          fill="var(--cat-fur)"
        />
        {/* Cat head & pointed ears matching kuroneko_cat_foreground silhouette */}
        <path
          d="M21.2 26.8L20.3 15.8C20.1 13.7 22.4 12.4 24.2 13.5L31.4 18C34 17.4 36.9 17.4 39.4 18L46.1 12.6C47.8 11.3 50.3 12.4 50.3 14.6L50 25.5C52.6 28.4 53.5 32.3 52.1 36C50.2 40.8 44.2 43.6 36.4 43.6C28.2 43.6 21.8 40.2 20.1 35C19.2 32.2 19.7 29.2 21.2 26.8Z"
          fill="var(--cat-fur)"
        />
        {/* Left glowing mint eye */}
        <ellipse cx="30.6" cy="30.8" rx="5.1" ry="4.5" transform="rotate(-7 30.6 30.8)" fill="var(--cat-eye)" />
        <ellipse cx="31.7" cy="30.7" rx="1.65" ry="3.2" transform="rotate(-5 31.7 30.7)" fill="var(--cat-fur)" />
        <circle cx="29.4" cy="29.2" r="1.05" fill="#FFFFFF" opacity="0.85" />
        {/* Right glowing mint eye */}
        <ellipse cx="43.6" cy="29.4" rx="4.7" ry="4.3" transform="rotate(-7 43.6 29.4)" fill="var(--cat-eye)" />
        <ellipse cx="44.5" cy="29.3" rx="1.55" ry="3.05" transform="rotate(-5 44.5 29.3)" fill="var(--cat-fur)" />
        <circle cx="42.4" cy="27.9" r="0.98" fill="#FFFFFF" opacity="0.85" />
      </svg>
    </span>
  );
}
