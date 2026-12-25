import { redirect } from "next/navigation";
import { createServerSupabaseClient, isSupabaseServerConfigured } from "./server";
import type { Profile } from "@/lib/types";

export async function getCurrentProfile(): Promise<{
  profile: Profile | null;
  previewMode: boolean;
}> {
  if (!isSupabaseServerConfigured()) {
    return {
      previewMode: true,
      profile: {
        id: "preview-owner",
        email: "preview@local.dev",
        display_name: "Preview Owner",
        role: "owner",
      },
    };
  }

  const supabase = await createServerSupabaseClient();
  if (!supabase) {
    return { profile: null, previewMode: true };
  }

  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { profile: null, previewMode: false };
  }

  const { data: profile } = await supabase
    .from("profiles")
    .select("id, email, display_name, role")
    .eq("id", user.id)
    .maybeSingle();

  if (!profile) {
    return {
      previewMode: false,
      profile: {
        id: user.id,
        email: user.email ?? "",
        display_name: user.email?.split("@")[0] ?? "Member",
        role: "friend",
      },
    };
  }

  return { profile: profile as Profile, previewMode: false };
}

export async function requireAuthenticatedProfile(): Promise<{
  profile: Profile;
  previewMode: boolean;
}> {
  const { profile, previewMode } = await getCurrentProfile();
  if (!profile) {
    redirect("/login");
  }
  return { profile, previewMode };
}

export async function requireOwnerProfile(): Promise<{
  profile: Profile;
  previewMode: boolean;
}> {
  const { profile, previewMode } = await requireAuthenticatedProfile();
  if (profile.role !== "owner") {
    redirect("/dashboard?error=owner_only");
  }
  return { profile, previewMode };
}
