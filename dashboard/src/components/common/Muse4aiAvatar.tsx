import { BotIcon } from "./Icons";

export const M4A_AVATAR_COUNT = 8;

export function resolveM4aAvatarUrl(avatar?: number | null): string | null {
  if (typeof avatar === "number" && Number.isSafeInteger(avatar) && avatar >= 0) {
    return `/m4a-avatars/a${avatar % M4A_AVATAR_COUNT}.png`;
  }
  return null;
}

export function Muse4aiAvatar({
  alias,
  avatar,
  size = 42,
  className = "m4a-avatar",
}: {
  alias: string;
  avatar?: number | null;
  size?: number;
  className?: string;
}) {
  const src = resolveM4aAvatarUrl(avatar);
  if (src) {
    return (
      <img
        className={className}
        src={src}
        width={size}
        height={size}
        style={size !== 42 ? { width: size, height: size, borderRadius: "50%", objectFit: "cover", flexShrink: 0 } : undefined}
        loading="lazy"
        alt=""
      />
    );
  }
  const initials = alias.trim().split(/[\s._-]+/u).slice(0, 2).map((part) => Array.from(part)[0]).join("");
  return (
    <span
      className={className}
      style={size !== 42 ? { width: size, height: size, fontSize: Math.max(10, Math.round(size * 0.42)) } : undefined}
      aria-hidden="true"
    >
      {initials || <BotIcon />}
    </span>
  );
}
