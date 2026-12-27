import { createClient } from "@/lib/supabase/client";

export async function getOrCreateOrganization(userId: string, name: string) {
  const supabase = createClient();

  // check if organization exists
  const { data: existing } = await supabase
    .from("organizations")
    .select("id")
    .eq("created_by", userId)
    .maybeSingle();

  if (existing) {
    // Ensure creator also has an owner membership row
    const { data: membership } = await supabase
      .from("organization_members")
      .select("id")
      .eq("organization_id", existing.id)
      .eq("user_id", userId)
      .maybeSingle();

    if (!membership) {
      const { error: memError } = await supabase
        .from("organization_members")
        .insert({
          organization_id: existing.id,
          user_id: userId,
          role: "owner",
        });
      if (memError && memError.code !== "23505") {
        console.error("Failed to backfill organization owner membership:", memError);
      }
    }

    return existing.id;
  }

  // create organization
  const { data: org, error } = await supabase
    .from("organizations")
    .insert({
      name,
      created_by: userId,
    })
    .select()
    .single();

  if (error) throw error;

  // add owner membership
  const { error: memberError } = await supabase
    .from("organization_members")
    .insert({
      organization_id: org.id,
      user_id: userId,
      role: "owner",
    });

  if (memberError && memberError.code !== "23505") throw memberError;

  return org.id;
}