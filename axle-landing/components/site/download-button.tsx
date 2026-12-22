"use client";

import { useEffect, useState } from "react";
import { Smartphone } from "lucide-react";
import { Button } from "@/components/ui/button";
import { LogoMark } from "./logo";
import { AppleIcon, LinuxIcon, WindowsIcon } from "./os-icons";

export type OS = "mac" | "windows" | "linux";
export type MobileOS = "ios" | "android";

export const OS_LABELS: Record<OS, string> = {
  mac: "Download for macOS",
  windows: "Download for Windows",
  linux: "Download for Linux",
};

export function detectOS(): OS | null {
  if (typeof navigator === "undefined") return null;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = (nav.userAgentData?.platform || nav.platform || "").toLowerCase();
  const ua = nav.userAgent.toLowerCase();
  if (/android|cros|iphone|ipad|ipod|windows phone/.test(ua) || (/macintosh/.test(ua) && /mobile\/\w+/.test(ua))) return null;
  if (platform.includes("mac") || /macintosh|mac os x/.test(ua)) return "mac";
  if (platform.includes("win") || /windows/.test(ua)) return "windows";
  if (platform.includes("linux") || platform.includes("x11") || /linux|x11/.test(ua)) return "linux";
  return null;
}

export function detectMobileOS(): MobileOS | null {
  if (typeof navigator === "undefined") return null;
  const ua = navigator.userAgent.toLowerCase();
  if (/android/.test(ua)) return "android";
  if (/iphone|ipad|ipod/.test(ua) || (/macintosh/.test(ua) && /mobile\/\w+/.test(ua))) return "ios";
  // Mobile browsers in "desktop site" mode report desktop UAs (Android -> Linux,
  // iOS/iPadOS -> Mac). The primary pointer is still a touch screen, so use that
  // to keep showing the phone icon instead of falling back to the desktop OS.
  if (typeof window === "undefined" || !window.matchMedia) return null;
  if (/cros/.test(ua)) return null;
  const touchPrimary = window.matchMedia("(hover: none) and (pointer: coarse)").matches;
  if (!touchPrimary || !(navigator.maxTouchPoints > 0)) return null;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = (nav.userAgentData?.platform || nav.platform || "").toLowerCase();
  if (platform.includes("mac") || /macintosh|mac os x/.test(ua)) return "ios";
  if (platform.includes("linux") || platform.includes("x11") || /linux|x11/.test(ua)) return "android";
  return null;
}

export function DownloadButton({
  className,
  variant = "primary",
  size = "lg",
  href = "/download",
  iconClassName = "h-[17px] w-[17px]",
  logoClassName = "h-[18px] w-[16px]",
  mobileLabel,
}: {
  className?: string;
  variant?: "primary" | "secondary" | "ghost";
  size?: "md" | "lg";
  href?: string;
  iconClassName?: string;
  logoClassName?: string;
  mobileLabel?: string;
}) {
  const [os, setOs] = useState<OS | null>(null);
  const [mobileOS, setMobileOS] = useState<MobileOS | null>(null);
  useEffect(() => {
    setOs(detectOS());
    setMobileOS(detectMobileOS());
  }, []);
  const Icon = os === "mac" ? AppleIcon : os === "windows" ? WindowsIcon : os === "linux" ? LinuxIcon : null;
  const MobileIcon = mobileOS === "ios" ? AppleIcon : Smartphone;
  const isMobile = Boolean(mobileLabel && mobileOS);
  const osIconClass = `${iconClassName}${mobileLabel ? " download-os-icon" : ""}`;
  const osLogoClass = `${logoClassName}${mobileLabel ? " download-os-icon" : ""}`;
  const classes = [className, isMobile ? "download-mobile-active" : null].filter(Boolean).join(" ");
  return (
    <Button href={href} className={classes || undefined} variant={variant} size={size} ariaLabel={mobileLabel ? undefined : (os ? OS_LABELS[os] : "Download Axle")}>
      {Icon ? <Icon className={osIconClass} /> : <LogoMark className={osLogoClass} />}
      <span className={mobileLabel ? "download-os-label" : undefined}>{os ? OS_LABELS[os] : "Download Axle"}</span>
      {mobileLabel ? (
        <>
          <MobileIcon className="download-mobile-icon" />
          <span className="download-mobile-label">{mobileLabel}</span>
        </>
      ) : null}
    </Button>
  );
}
