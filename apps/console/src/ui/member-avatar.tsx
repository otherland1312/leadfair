// @relation(US-125, scope=file)
// <MemberAvatar>: a member's photo or their initials, in the token sizes sm 32 / md 40 / lg 64
// (@leadfair/design-tokens/avatar, shared with the phone). The photo URL is a short-lived signed URL the API hands to
// members of the same workspace; when it fails to load (expired, removed) the initials show. Decorative next to the
// member's name (alt=""); pass `label` where the avatar stands alone.
import { useEffect, useState } from "react";
import { avatarFace, readPhoto, type AvatarSize } from "@leadfair/design-tokens/avatar";

export function MemberAvatar({
  name,
  photo,
  size = "md",
  label,
  testId,
}: {
  name: string;
  photo?: unknown;
  size?: AvatarSize;
  label?: string;
  testId?: string;
}) {
  const p = readPhoto(photo);
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [p?.sha]);
  const face = avatarFace({ name, photo: p, failed });
  return (
    <span
      className={`avatar avatar-${size}`}
      data-testid={testId}
      data-photo={face.kind === "photo" ? p!.sha : undefined}
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
    >
      {face.kind === "photo" ? (
        <img
          src={face.uri}
          alt=""
          width={1}
          height={1}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
        />
      ) : (
        face.text
      )}
    </span>
  );
}
