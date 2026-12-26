#if TESTSEAM
#nullable enable
using System;
using System.Security.Cryptography;
using System.Text;

namespace Ghostty.Testing;

/// <summary>
/// The seam-launch proof: one value, computed by the seam-launch
/// tool and checked by the app, that says "this instance was started through
/// seam-launch". The ONE source of it: the same file is compiled into the
/// app (Debug, TESTSEAM) and into windows/tools/seam-launch, which links it.
///
/// What it is: a guard against accidents. A harness that starts a seam
/// instance any other way (a bare Start-Process, a copied launch line, a
/// person's shell that still carries WINTTY_TEST_SEAM) has no proof, so the
/// app can tell it was not launched through the one door that also carries
/// the instance's identity.
///
/// What it is NOT: a security boundary. The key is in this source file, so
/// anyone who can read it can compute a proof. It authenticates nothing and
/// must never be used to decide what a caller is allowed to do.
///
/// The value is lowercase hex HMAC-SHA256 keyed with a fixed string over the
/// seam token and the identity JSON exactly as they appear in the child's
/// environment, so the proof binds that token to that identity.
/// </summary>
internal static class SeamLaunchProof
{
    public const string ProofVariable = "WINTTY_TEST_LAUNCH_PROOF";
    public const string IdentityVariable = "WINTTY_TEST_IDENTITY";

    // Not a secret: see the class comment. Versioned so a change to the
    // message shape cannot be mistaken for the old one.
    private static readonly byte[] Key = Encoding.UTF8.GetBytes("wintty seam-launch proof v1");

    public static string Compute(string seamToken, string identityJson)
    {
        var message = Encoding.UTF8.GetBytes(seamToken + "\n" + identityJson);
        return Convert.ToHexStringLower(HMACSHA256.HashData(Key, message));
    }

    public static bool Verify(string? seamToken, string? identityJson, string? proof)
    {
        if (string.IsNullOrEmpty(seamToken) || string.IsNullOrEmpty(identityJson) || string.IsNullOrEmpty(proof))
        {
            return false;
        }
        var expected = Encoding.UTF8.GetBytes(Compute(seamToken, identityJson));
        var actual = Encoding.UTF8.GetBytes(proof);
        return CryptographicOperations.FixedTimeEquals(expected, actual);
    }
}
#endif
