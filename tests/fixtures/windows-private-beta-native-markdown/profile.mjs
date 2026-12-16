import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Only a newly allocated scratch tree. Never open or alter a user profile. */
export async function isolatedProfile(t, { initialized = true } = {}) {
	const parent = await realpath(await mkdtemp(join(tmpdir(), "lh-dsh-ntfs-")));
	t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5 }));
	const root = join(parent, "LearnHarness DSH Private Beta");
	const dsh = join(root, "data", "dsh");
	const home = join(dsh, "home");
	const workspace = join(dsh, "workspace");
	await mkdir(root);
	const setFixtureAcl = [
		"$ErrorActionPreference = 'Stop'",
		"$user = [Security.Principal.WindowsIdentity]::GetCurrent().User",
		"foreach ($p in @($env:LH_FIXTURE_PARENT, $env:LH_FIXTURE_ROOT)) {",
		"  $acl = [Security.AccessControl.DirectorySecurity]::new()",
		"  $acl.SetOwner($user)",
		"  $acl.SetAccessRuleProtection($true, $false)",
		"  foreach ($sid in @($user,[Security.Principal.SecurityIdentifier]::new('S-1-5-18'),[Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))) {",
		"    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ObjectInherit, ContainerInherit','None','Allow'))",
		"  }",
		"  [IO.Directory]::SetAccessControl($p,$acl)",
		"}",
	].join("\n");
	execFileSync(join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
		["-NoProfile", "-NonInteractive", "-Command", setFixtureAcl],
		{ windowsHide: true, env: { ...process.env, LH_FIXTURE_PARENT: parent, LH_FIXTURE_ROOT: root } });
	await writeFile(join(root, ".learnharness-dsh-private-beta-product-profile-v1"),
		"learnharness-dsh-private-beta-product-profile-v1\n", { flag: "wx" });
	await mkdir(workspace, { recursive: true });
	await mkdir(initialized ? join(home, "profiles", "web") : home, { recursive: true });
	return { parent, root, dsh, home, workspace };
}
