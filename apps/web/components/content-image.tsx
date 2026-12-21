import NextImage from "next/image";
import type { ComponentProps } from "react";
// CMS assets are already resized on upload. Serve the actual URL so private
// draft previews retain cookies and unpublishing is not bypassed by image cache.
export function ContentImage({
  src,
  ...props
}: ComponentProps<typeof NextImage>) {
  return (
    <NextImage
      {...props}
      src={src}
      unoptimized={
        props.unoptimized ||
        (typeof src === "string" && !src.startsWith("/images/"))
      }
    />
  );
}
