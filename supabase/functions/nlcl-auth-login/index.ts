// ==============================================================================
// RepPulse Pharma SFA — Trusted Authentication Broker Edge Function
// Function: nlcl-auth-login
// Security Boundary: Runs strictly on Supabase Deno Edge Infrastructure.
// Privileges: Uses SUPABASE_SERVICE_ROLE_KEY internally to broker official sessions.
// Safety Guarantee: Never exposes service_role key, passwords, or tokens in logs.
// ==============================================================================

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.8";
import bcrypt from "https://esm.sh/bcryptjs@2.4.3";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

// SHA-256 helper for activation tokens
async function sha256Hex(str: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// Server-side deterministic high-entropy password derivation
// Independent of the 4-digit PIN; uses service role secret as HMAC key
async function deriveAuthPassword(employeeId: string, serverSecret: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(serverSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(`nlcl_auth_pwd_${employeeId}`));
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `NLCL!Sec#${hex.slice(0, 32)}*9`;
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const supabaseServiceRole = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";

  if (!supabaseUrl || !supabaseServiceRole) {
    return new Response(
      JSON.stringify({ error: "Server configuration missing: SUPABASE_URL or service key" }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }

  const supabaseAdmin = createClient(supabaseUrl, supabaseServiceRole, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const supabasePublic = createClient(supabaseUrl, supabaseAnonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  try {
    const body = await req.json();
    const action = body.action;

    // --------------------------------------------------------------------------
    // ACTION: ACTIVATE (First-time Activation Protocol)
    // --------------------------------------------------------------------------
    if (action === "activate") {
      const { employeeCode, phone, activationToken, newPin } = body;

      if (!employeeCode || !phone || !activationToken || !newPin) {
        return new Response(
          JSON.stringify({ error: "Missing required fields for activation." }),
          { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      if (typeof newPin !== "string" || !/^\d{4}$/.test(newPin.trim())) {
        return new Response(
          JSON.stringify({ error: "PIN must be exactly 4 numeric digits." }),
          { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      const cleanCode = employeeCode.trim().toUpperCase();
      const cleanPhone = phone.trim().replace(/\D/g, "");
      const cleanToken = activationToken.trim();
      const cleanPin = newPin.trim();

      // Fetch employee from database
      const { data: employee, error: empErr } = await supabaseAdmin
        .from("employees")
        .select("*")
        .eq("employee_code", cleanCode)
        .eq("is_active", true)
        .maybeSingle();

      if (empErr || !employee) {
        return new Response(
          JSON.stringify({ error: "Active employee record not found for provided code." }),
          { status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      // Verify phone matches registered employee phone
      const empPhoneClean = (employee.phone || "").replace(/\D/g, "");
      if (empPhoneClean !== cleanPhone && !empPhoneClean.endsWith(cleanPhone) && !cleanPhone.endsWith(empPhoneClean)) {
        return new Response(
          JSON.stringify({ error: "Provided phone number does not match registered employee phone." }),
          { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      // Check if already activated
      if (employee.is_activated) {
        return new Response(
          JSON.stringify({ error: "Employee account has already been activated. Please log in with your PIN." }),
          { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      // Verify activation token hash
      const tokenHash = await sha256Hex(cleanToken);
      if (!employee.activation_code_hash || employee.activation_code_hash !== tokenHash) {
        return new Response(
          JSON.stringify({ error: "Invalid single-use activation token." }),
          { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      // Verify token has not expired
      if (employee.activation_code_expires_at) {
        const expiry = new Date(employee.activation_code_expires_at).getTime();
        if (Date.now() > expiry) {
          return new Response(
            JSON.stringify({ error: "Activation token has expired. Please contact your manager for a new token." }),
            { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }
      }

      // Hash PIN with bcrypt
      const pinHash = await bcrypt.hash(cleanPin, 10);

      const employeeEmail = (employee.email || "").trim().toLowerCase();
      if (!employeeEmail) {
        return new Response(
          JSON.stringify({ error: "Employee account is missing an email identity." }),
          { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      // High-entropy server-only auth password
      const serverAuthPassword = await deriveAuthPassword(employee.id, supabaseServiceRole);

      // Check if user already exists in auth.users
      let authUserId = employee.auth_user_id;

      if (!authUserId) {
        // Attempt to create auth user with Email identity
        const { data: newUser, error: createAuthErr } = await supabaseAdmin.auth.admin.createUser({
          email: employeeEmail,
          password: serverAuthPassword,
          email_confirm: true,
          user_metadata: {
            employee_id: employee.id,
            employee_code: employee.employee_code,
            name: employee.name,
            role: employee.role,
          },
        });

        if (createAuthErr) {
          // If already exists, find existing user by email
          const { data: userList } = await supabaseAdmin.auth.admin.listUsers();
          const existing = userList?.users?.find(
            (u) => u.email && u.email.toLowerCase() === employeeEmail
          );
          if (existing) {
            authUserId = existing.id;
            const { error: updateErr } = await supabaseAdmin.auth.admin.updateUserById(authUserId, {
              email: employeeEmail,
              password: serverAuthPassword,
              email_confirm: true,
            });
            if (updateErr) {
              return new Response(
                JSON.stringify({ error: `Auth update failed: ${updateErr.message}` }),
                { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
              );
            }
          } else {
            return new Response(
              JSON.stringify({ error: `Auth creation failed: ${createAuthErr.message}` }),
              { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
            );
          }
        } else if (newUser?.user) {
          authUserId = newUser.user.id;
        }
      } else {
        // Preserve existing auth_user_id and sync email & password
        const { error: updateErr } = await supabaseAdmin.auth.admin.updateUserById(authUserId, {
          email: employeeEmail,
          password: serverAuthPassword,
          email_confirm: true,
        });
        if (updateErr) {
          return new Response(
            JSON.stringify({ error: `Auth update failed: ${updateErr.message}` }),
            { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }
      }

      // Update employee record: set activated, invalidate single-use token, save pin_hash, link auth_user_id
      const nowIso = new Date().toISOString();
      const { error: updateEmpErr } = await supabaseAdmin
        .from("employees")
        .update({
          auth_user_id: authUserId,
          pin_hash: pinHash,
          is_activated: true,
          activated_at: nowIso,
          activation_code_hash: null,
          activation_code_expires_at: null,
          failed_login_attempts: 0,
          locked_until: null,
        })
        .eq("id", employee.id);

      if (updateEmpErr) {
        return new Response(
          JSON.stringify({ error: `Failed to update employee activation: ${updateEmpErr.message}` }),
          { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      // Obtain official Supabase session via password grant
      const { data: sessionData, error: sessionErr } = await supabasePublic.auth.signInWithPassword({
        email: employeeEmail,
        password: serverAuthPassword,
      });

      if (sessionErr || !sessionData?.session) {
        return new Response(
          JSON.stringify({
            error: `Activation succeeded, but initial session grant failed: ${sessionErr?.message || "unknown"}`,
            isActivated: true,
          }),
          { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      return new Response(
        JSON.stringify({
          success: true,
          message: "Account successfully activated.",
          access_token: sessionData.session.access_token,
          refresh_token: sessionData.session.refresh_token,
          expires_in: sessionData.session.expires_in,
          expires_at: sessionData.session.expires_at,
          user: {
            id: authUserId,
            employee_id: employee.id,
            employee_code: employee.employee_code,
            name: employee.name,
            role: employee.role,
          },
        }),
        { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // --------------------------------------------------------------------------
    // ACTION: LOGIN (Phone/Code + 4-Digit PIN)
    // --------------------------------------------------------------------------
    if (action === "login") {
      const { employeeCode, phone, pin } = body;
      const cleanPin = (pin || "").trim();

      if (!cleanPin || (!employeeCode && !phone)) {
        return new Response(
          JSON.stringify({ error: "Employee code/phone and 4-digit PIN are required." }),
          { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      // Query employee by code or phone
      let query = supabaseAdmin.from("employees").select("*").eq("is_active", true);
      if (employeeCode) {
        query = query.eq("employee_code", employeeCode.trim().toUpperCase());
      } else {
        const cleanDigits = phone.trim().replace(/\D/g, "");
        query = query.or(`phone.eq.${cleanDigits},phone.eq.+91${cleanDigits}`);
      }

      const { data: employee, error: empErr } = await query.maybeSingle();

      if (empErr || !employee) {
        return new Response(
          JSON.stringify({ error: "Invalid credentials: employee not found." }),
          { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      // Check lockout status
      if (employee.locked_until) {
        const lockTime = new Date(employee.locked_until).getTime();
        const now = Date.now();
        if (now < lockTime) {
          const remainingMins = Math.ceil((lockTime - now) / (60 * 1000));
          return new Response(
            JSON.stringify({
              error: `Account is temporarily locked due to repeated failed attempts. Please try again in ${remainingMins} minute(s).`,
              isLocked: true,
              lockedUntil: employee.locked_until,
            }),
            { status: 429, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }
      }

      // Check activation
      if (!employee.is_activated) {
        return new Response(
          JSON.stringify({
            error: "Account has not been activated yet. Please activate with your manager-provided token.",
            needsActivation: true,
          }),
          { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      // Require pin_hash
      if (!employee.pin_hash) {
        return new Response(
          JSON.stringify({
            error: "Account PIN has not been configured. Please activate your account first.",
            needsActivation: true,
          }),
          { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      // Verify PIN against bcrypt pin_hash
      const isPinValid = await bcrypt.compare(cleanPin, employee.pin_hash);

      if (!isPinValid) {
        const newAttempts = (employee.failed_login_attempts || 0) + 1;
        let newLockedUntil = null;

        // 5 consecutive failed attempts locks account for 15 minutes
        if (newAttempts >= 5) {
          newLockedUntil = new Date(Date.now() + 15 * 60 * 1000).toISOString();
        }

        await supabaseAdmin
          .from("employees")
          .update({
            failed_login_attempts: newAttempts,
            locked_until: newLockedUntil,
          })
          .eq("id", employee.id);

        if (newAttempts >= 5) {
          return new Response(
            JSON.stringify({
              error: "Account locked for 15 minutes due to 5 failed PIN attempts.",
              isLocked: true,
            }),
            { status: 429, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }

        const remaining = 5 - newAttempts;
        return new Response(
          JSON.stringify({
            error: `Incorrect 4-digit PIN. ${remaining} attempt(s) remaining before lockout.`,
            remainingAttempts: remaining,
          }),
          { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      // Reset failed attempts on success
      await supabaseAdmin
        .from("employees")
        .update({ failed_login_attempts: 0, locked_until: null })
        .eq("id", employee.id);

      const employeeEmail = (employee.email || "").trim().toLowerCase();
      if (!employee.auth_user_id || !employeeEmail) {
        return new Response(
          JSON.stringify({
            error: "Employee account is not linked to an Email Auth identity.",
          }),
          { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      // Derive deterministic server-only auth password
      const serverAuthPassword = await deriveAuthPassword(employee.id, supabaseServiceRole);

      // Ensure existing auth user email & password match derived secret (never create duplicate Auth user)
      const { error: updateAuthErr } = await supabaseAdmin.auth.admin.updateUserById(employee.auth_user_id, {
        email: employeeEmail,
        password: serverAuthPassword,
        email_confirm: true,
      });

      if (updateAuthErr) {
        return new Response(
          JSON.stringify({
            error: `Authentication failed to sync identity: ${updateAuthErr.message}`,
          }),
          { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      // Obtain official GoTrue session using Email Auth
      const { data: sessionData, error: sessionErr } = await supabasePublic.auth.signInWithPassword({
        email: employeeEmail,
        password: serverAuthPassword,
      });

      if (sessionErr || !sessionData?.session) {
        return new Response(
          JSON.stringify({
            error: `Authentication failed to issue session: ${sessionErr?.message || "unknown"}`,
          }),
          { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      // Return official Supabase session tokens
      return new Response(
        JSON.stringify({
          success: true,
          access_token: sessionData.session.access_token,
          refresh_token: sessionData.session.refresh_token,
          expires_in: sessionData.session.expires_in,
          expires_at: sessionData.session.expires_at,
          user: {
            id: employee.auth_user_id || sessionData.session.user.id,
            employee_id: employee.id,
            employee_code: employee.employee_code,
            name: employee.name,
            role: employee.role,
          },
        }),
        { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    return new Response(
      JSON.stringify({ error: `Unsupported action '${action}'. Expected 'activate' or 'login'.` }),
      { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (err: any) {
    return new Response(
      JSON.stringify({ error: `Server error: ${err.message}` }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
