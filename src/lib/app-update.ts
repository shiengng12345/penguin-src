interface ReleaseWelcomeInput {
  currentVersion: string;
  lastSeenVersion: string | null;
}

export function shouldShowReleaseWelcome({
  currentVersion,
  lastSeenVersion,
}: ReleaseWelcomeInput): boolean {
  const version = currentVersion.trim();
  return version.length > 0 && version !== lastSeenVersion;
}
