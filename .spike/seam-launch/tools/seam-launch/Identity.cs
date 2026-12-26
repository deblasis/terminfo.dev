using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace SeamLaunch;

/// <summary>
/// The test-instance identity schema: the same rules the release
/// harness's identity library (ConvertTo-TestIdentityJson) enforces on the
/// way out, checked again here on the way in: seam-launch refuses to start
/// an instance whose descriptor the PowerShell side would not have written. Characters are judged per Unicode code point (rune), so a format
/// character outside the BMP (the U+E0001-E007F tag characters) is caught
/// as itself rather than as two surrogate halves; a lone surrogate is not a
/// rune and is refused on its own. Length caps still count UTF-16 units.
/// </summary>
public static class Identity
{
    private static readonly string[] Keys = ["v", "scenario", "owner", "role", "row", "tier", "tree", "pin", "verdict"];
    private static readonly string[] TextKeys = ["scenario", "owner", "role", "row", "tier", "tree", "pin", "verdict"];
    private static readonly string[] Required = ["scenario", "owner", "role", "row"];
    private static readonly string[] Roles = ["under-test", "baseline"];
    private static readonly string[] Rows = ["shown", "hidden"];
    private static readonly string[] Tiers = ["oss", "sponsor", "pro", "pro-legacy"];
    private static readonly string[] Verdicts = ["pending", "green", "red"];
    private static readonly Regex Pin = new("^[0-9a-f]{7,40}\\z", RegexOptions.CultureInvariant);

    private static int Cap(string key) => key switch
    {
        "scenario" => 120,
        "owner" => 80,
        "tree" => 200,
        _ => 40,
    };

    /// <summary>Null when <paramref name="json"/> is a valid descriptor, else a one-line reason.</summary>
    public static string? Validate(string json)
    {
        if (string.IsNullOrEmpty(json))
        {
            return "test identity: empty";
        }
        // A raw lone surrogate would be transcoded to U+FFFD by the parser
        // and accepted; judge the text before it gets that far.
        if (HasLoneSurrogate(json))
        {
            return "test identity: carries half of a surrogate pair";
        }

        JsonDocument doc;
        try
        {
            doc = JsonDocument.Parse(json);
        }
        catch (JsonException ex)
        {
            return "test identity: not JSON: " + OneLine(ex.Message);
        }

        using (doc)
        {
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                return "test identity: not a JSON object";
            }

            var fields = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
            foreach (var prop in root.EnumerateObject())
            {
                if (!Keys.Contains(prop.Name, StringComparer.Ordinal))
                {
                    return $"test identity: unknown field '{Echo(prop.Name)}'";
                }
                if (!fields.TryAdd(prop.Name, prop.Value))
                {
                    return $"test identity: duplicate field '{Echo(prop.Name)}'";
                }
            }

            // Typed, not coerced: the JSON number 1, written as 1. Not "1",
            // true, 1.0, 1e0 or [1].
            if (!fields.TryGetValue("v", out var v) || v.ValueKind != JsonValueKind.Number || v.GetRawText() != "1")
            {
                return "test identity: v must be 1";
            }

            var text = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach (var key in TextKeys)
            {
                if (!fields.TryGetValue(key, out var el))
                {
                    continue;
                }
                if (el.ValueKind != JsonValueKind.String)
                {
                    if (Required.Contains(key))
                    {
                        return $"test identity: {key} is required text";
                    }
                    return $"test identity: {key} must be text";
                }
                string value;
                try
                {
                    value = el.GetString()!;
                }
                catch (InvalidOperationException)
                {
                    // An escaped lone surrogate (\uD83D) is refused by the reader.
                    return $"test identity: {key} carries half of a surrogate pair";
                }
                text[key] = value;
            }

            foreach (var key in Required)
            {
                if (!text.TryGetValue(key, out var value) || value.Length == 0)
                {
                    return $"test identity: {key} is required text";
                }
            }

            foreach (var key in TextKeys)
            {
                if (!text.TryGetValue(key, out var value))
                {
                    continue;
                }
                if (value.Length > Cap(key))
                {
                    return $"test identity: {key} is {value.Length} characters; the cap is {Cap(key)}";
                }
                if (HasBadChar(value))
                {
                    return $"test identity: {key} carries a control, format or separator character";
                }
                if (HasLoneSurrogate(value))
                {
                    return $"test identity: {key} carries half of a surrogate pair";
                }
            }

            if (!Roles.Contains(text["role"], StringComparer.Ordinal))
            {
                return $"test identity: Role '{OneLine(text["role"])}' is not under-test or baseline";
            }
            if (!Rows.Contains(text["row"], StringComparer.Ordinal))
            {
                return $"test identity: row '{OneLine(text["row"])}' is not shown or hidden";
            }
            if (text.TryGetValue("tier", out var tier) && !Tiers.Contains(tier, StringComparer.Ordinal))
            {
                return $"test identity: Tier '{OneLine(tier)}' is not one of {string.Join(", ", Tiers)}";
            }
            if (text.TryGetValue("verdict", out var verdict) && !Verdicts.Contains(verdict, StringComparer.Ordinal))
            {
                return $"test identity: Verdict '{OneLine(verdict)}' is not pending, green or red";
            }
            if (text.TryGetValue("pin", out var pin) && !Pin.IsMatch(pin))
            {
                return $"test identity: pin '{OneLine(pin)}' is not a lowercase hex commit";
            }
            return null;
        }
    }

    // Controls (C0 and C1), format characters (bidi overrides, zero-width),
    // and the line and paragraph separators: anything that can make a label
    // lie about itself, hide part of itself, or split the row. Judged per
    // code point, not per UTF-16 unit: the invisible tag characters
    // (U+E0001-E007F) are format characters outside the BMP, and a unit-wise
    // check sees only their two surrogate halves. A lone surrogate is not a
    // rune; HasLoneSurrogate refuses it on its own.
    private static bool HasBadChar(string value)
    {
        foreach (var rune in value.EnumerateRunes())
        {
            switch (Rune.GetUnicodeCategory(rune))
            {
                case UnicodeCategory.Control:
                case UnicodeCategory.Format:
                case UnicodeCategory.LineSeparator:
                case UnicodeCategory.ParagraphSeparator:
                    return true;
            }
        }
        return false;
    }

    private static bool HasLoneSurrogate(string value)
    {
        for (var i = 0; i < value.Length; i++)
        {
            var c = value[i];
            if (char.IsHighSurrogate(c))
            {
                if (i + 1 < value.Length && char.IsLowSurrogate(value[i + 1]))
                {
                    i++;
                    continue;
                }
                return true;
            }
            if (char.IsLowSurrogate(c))
            {
                return true;
            }
        }
        return false;
    }

    // The longest field name a reason echoes, in UTF-16 units: enough to
    // recognise a typo, short of letting the input fill the message.
    internal const int EchoCap = 40;

    // A field name as a reason may quote it: capped, then escaped like any
    // other text the reason carries.
    private static string Echo(string name)
        => name.Length <= EchoCap ? OneLine(name) : OneLine(name[..EchoCap]) + "...";

    // Text from the input, made safe to print: every control, format,
    // surrogate, private-use or unassigned unit (\p{C}) and the line and
    // paragraph separators become \uXXXX, so an escape sequence, a bell or
    // a bidi override in a descriptor reaches the terminal as text, and the
    // reason stays one line.
    private static readonly Regex Unprintable = new(@"[\p{C}\p{Zl}\p{Zp}]", RegexOptions.CultureInvariant);

    private static string OneLine(string s)
        => Unprintable.Replace(s, m => "\\u" + ((int)m.Value[0]).ToString("X4", CultureInfo.InvariantCulture));
}
