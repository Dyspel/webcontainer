use std::cmp::Ordering;
use std::fmt;
use std::str::FromStr;

/// A semantic version: major.minor.patch[-prerelease][+build].
#[derive(Debug, Clone, Eq, PartialEq, Hash)]
pub struct Version {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    pub prerelease: Vec<PreReleasePart>,
    pub build: Vec<String>,
}

#[derive(Debug, Clone, Eq, PartialEq, Hash)]
pub enum PreReleasePart {
    Num(u64),
    Str(String),
}

impl Ord for PreReleasePart {
    fn cmp(&self, other: &Self) -> Ordering {
        match (self, other) {
            (PreReleasePart::Num(a), PreReleasePart::Num(b)) => a.cmp(b),
            (PreReleasePart::Str(a), PreReleasePart::Str(b)) => a.cmp(b),
            // Numeric identifiers always have lower precedence than alphanumeric
            (PreReleasePart::Num(_), PreReleasePart::Str(_)) => Ordering::Less,
            (PreReleasePart::Str(_), PreReleasePart::Num(_)) => Ordering::Greater,
        }
    }
}

impl PartialOrd for PreReleasePart {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Version {
    fn cmp(&self, other: &Self) -> Ordering {
        // Compare major.minor.patch first
        match self.major.cmp(&other.major) {
            Ordering::Equal => {}
            o => return o,
        }
        match self.minor.cmp(&other.minor) {
            Ordering::Equal => {}
            o => return o,
        }
        match self.patch.cmp(&other.patch) {
            Ordering::Equal => {}
            o => return o,
        }

        // Pre-release versions have lower precedence than release
        match (self.prerelease.is_empty(), other.prerelease.is_empty()) {
            (true, true) => Ordering::Equal,
            (true, false) => Ordering::Greater, // no prerelease > has prerelease
            (false, true) => Ordering::Less,
            (false, false) => {
                // Compare prerelease identifiers left to right
                for (a, b) in self.prerelease.iter().zip(other.prerelease.iter()) {
                    match a.cmp(b) {
                        Ordering::Equal => continue,
                        o => return o,
                    }
                }
                self.prerelease.len().cmp(&other.prerelease.len())
            }
        }
    }
}

impl PartialOrd for Version {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl fmt::Display for Version {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{}.{}", self.major, self.minor, self.patch)?;
        if !self.prerelease.is_empty() {
            write!(f, "-")?;
            for (i, part) in self.prerelease.iter().enumerate() {
                if i > 0 {
                    write!(f, ".")?;
                }
                match part {
                    PreReleasePart::Num(n) => write!(f, "{}", n)?,
                    PreReleasePart::Str(s) => write!(f, "{}", s)?,
                }
            }
        }
        if !self.build.is_empty() {
            write!(f, "+{}", self.build.join("."))?;
        }
        Ok(())
    }
}

impl FromStr for Version {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        parse_version(s.trim().trim_start_matches('v'))
    }
}

fn parse_version(input: &str) -> Result<Version, String> {
    // Split off +build first
    let (main, build_str) = match input.split_once('+') {
        Some((m, b)) => (m, Some(b)),
        None => (input, None),
    };

    // Split off -prerelease
    let (version_str, pre_str) = match main.split_once('-') {
        Some((v, p)) => (v, Some(p)),
        None => (main, None),
    };

    let parts: Vec<&str> = version_str.split('.').collect();
    if parts.len() != 3 {
        return Err(format!("Invalid version: '{}' (expected X.Y.Z)", input));
    }

    let major = parts[0]
        .parse::<u64>()
        .map_err(|_| format!("Invalid major version: '{}'", parts[0]))?;
    let minor = parts[1]
        .parse::<u64>()
        .map_err(|_| format!("Invalid minor version: '{}'", parts[1]))?;
    let patch = parts[2]
        .parse::<u64>()
        .map_err(|_| format!("Invalid patch version: '{}'", parts[2]))?;

    let prerelease = if let Some(pre) = pre_str {
        pre.split('.')
            .map(|p| {
                if let Ok(n) = p.parse::<u64>() {
                    PreReleasePart::Num(n)
                } else {
                    PreReleasePart::Str(p.to_string())
                }
            })
            .collect()
    } else {
        vec![]
    };

    let build = if let Some(b) = build_str {
        b.split('.').map(|s| s.to_string()).collect()
    } else {
        vec![]
    };

    Ok(Version {
        major,
        minor,
        patch,
        prerelease,
        build,
    })
}

/// A single comparator: op version (e.g., >=1.2.3)
#[derive(Debug, Clone)]
pub struct Comparator {
    pub op: Op,
    pub major: u64,
    pub minor: Option<u64>,
    pub patch: Option<u64>,
    pub prerelease: Vec<PreReleasePart>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Op {
    Exact, // = or empty
    Gt,    // >
    Gte,   // >=
    Lt,    // <
    Lte,   // <=
    Caret, // ^
    Tilde, // ~
}

impl Comparator {
    /// Check if a version satisfies this comparator.
    pub fn matches(&self, v: &Version) -> bool {
        match self.op {
            Op::Exact => self.matches_exact(v),
            Op::Gt => self.matches_gt(v),
            Op::Gte => self.matches_gte(v),
            Op::Lt => self.matches_lt(v),
            Op::Lte => self.matches_lte(v),
            Op::Caret => self.matches_caret(v),
            Op::Tilde => self.matches_tilde(v),
        }
    }

    fn to_version(&self) -> Version {
        Version {
            major: self.major,
            minor: self.minor.unwrap_or(0),
            patch: self.patch.unwrap_or(0),
            prerelease: self.prerelease.clone(),
            build: vec![],
        }
    }

    fn matches_exact(&self, v: &Version) -> bool {
        if v.major != self.major {
            return false;
        }
        if let Some(minor) = self.minor {
            if v.minor != minor {
                return false;
            }
        }
        if let Some(patch) = self.patch {
            if v.patch != patch {
                return false;
            }
        }
        if !self.prerelease.is_empty() && v.prerelease != self.prerelease {
            return false;
        }
        true
    }

    fn matches_gt(&self, v: &Version) -> bool {
        v > &self.to_version()
    }

    fn matches_gte(&self, v: &Version) -> bool {
        v >= &self.to_version()
    }

    fn matches_lt(&self, v: &Version) -> bool {
        v < &self.to_version()
    }

    fn matches_lte(&self, v: &Version) -> bool {
        v <= &self.to_version()
    }

    /// ^1.2.3 := >=1.2.3 <2.0.0
    /// ^0.2.3 := >=0.2.3 <0.3.0
    /// ^0.0.3 := >=0.0.3 <0.0.4
    fn matches_caret(&self, v: &Version) -> bool {
        let base = self.to_version();
        if v < &base {
            return false;
        }

        if self.major != 0 {
            v.major == self.major
        } else if self.minor.unwrap_or(0) != 0 {
            v.major == 0 && v.minor == self.minor.unwrap_or(0)
        } else if self.patch.is_some() {
            v.major == 0 && v.minor == 0 && v.patch == self.patch.unwrap_or(0)
        } else if self.minor.is_some() {
            v.major == 0
        } else {
            // ^0 means >=0.0.0
            true
        }
    }

    /// ~1.2.3 := >=1.2.3 <1.3.0
    /// ~1.2   := >=1.2.0 <1.3.0
    /// ~1     := >=1.0.0 <2.0.0
    fn matches_tilde(&self, v: &Version) -> bool {
        let base = self.to_version();
        if v < &base {
            return false;
        }

        if self.minor.is_some() {
            v.major == self.major && v.minor == self.minor.unwrap_or(0)
        } else {
            v.major == self.major
        }
    }
}

/// A version range: set of comparator sets joined by ||.
/// Each comparator set is a conjunction (AND); the range is a disjunction (OR).
#[derive(Debug, Clone)]
pub struct Range {
    pub comparator_sets: Vec<Vec<Comparator>>,
}

impl Range {
    /// Check if a version satisfies this range.
    ///
    /// node-semver's prerelease rule (P13c, measured 2026-07-31): a version
    /// WITH a prerelease tag only satisfies a comparator set if some
    /// comparator in that set itself carries a prerelease at the same
    /// `[major.minor.patch]` tuple. Plain numeric comparison alone made
    /// `8.0.0-beta.18` satisfy `>=5 <8` (it IS numerically below 8.0.0), so
    /// the resolver installed a vite 8 beta for qwik-city's `vite@>=5 <8` —
    /// something real npm never does — and the beta's rolldown dependency
    /// then killed the qwik build inside a binding stub.
    pub fn matches(&self, v: &Version) -> bool {
        self.comparator_sets.iter().any(|set| {
            if !set.iter().all(|comp| comp.matches(v)) {
                return false;
            }
            if v.prerelease.is_empty() {
                return true;
            }
            set.iter().any(|c| {
                !c.prerelease.is_empty()
                    && c.major == v.major
                    && c.minor == Some(v.minor)
                    && c.patch == Some(v.patch)
            })
        })
    }

    /// Find the highest version from a list that satisfies this range.
    pub fn max_satisfying<'a>(&self, versions: &'a [Version]) -> Option<&'a Version> {
        versions.iter().filter(|v| self.matches(v)).max()
    }
}

impl FromStr for Range {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        parse_range(s.trim())
    }
}

fn parse_range(input: &str) -> Result<Range, String> {
    // Handle "*" or "" as match-all
    if input.is_empty() || input == "*" || input == "x" || input == "X" {
        return Ok(Range {
            comparator_sets: vec![vec![Comparator {
                op: Op::Gte,
                major: 0,
                minor: Some(0),
                patch: Some(0),
                prerelease: vec![],
            }]],
        });
    }

    // Split on ||
    let sets: Result<Vec<Vec<Comparator>>, String> = input
        .split("||")
        .map(|set_str| parse_comparator_set(set_str.trim()))
        .collect();

    Ok(Range {
        comparator_sets: sets?,
    })
}

fn parse_comparator_set(input: &str) -> Result<Vec<Comparator>, String> {
    // Handle hyphen ranges: 1.0.0 - 2.0.0
    if let Some(idx) = input.find(" - ") {
        let low = input[..idx].trim();
        let high = input[idx + 3..].trim();
        let low_v = parse_partial_version(low)?;
        let high_v = parse_partial_version(high)?;
        return Ok(vec![
            Comparator {
                op: Op::Gte,
                major: low_v.0,
                minor: low_v.1,
                patch: low_v.2,
                prerelease: vec![],
            },
            Comparator {
                op: if high_v.2.is_some() { Op::Lte } else { Op::Lt },
                major: if high_v.2.is_some() || high_v.1.is_some() {
                    high_v.0
                } else {
                    high_v.0 + 1
                },
                minor: if high_v.2.is_some() {
                    high_v.1
                } else if high_v.1.is_some() {
                    Some(high_v.1.unwrap() + 1)
                } else {
                    Some(0)
                },
                patch: if high_v.2.is_some() {
                    high_v.2
                } else {
                    Some(0)
                },
                prerelease: vec![],
            },
        ]);
    }

    // Split on whitespace for conjunction.
    // npm ranges like ">= 2.1.2 < 3" put spaces between the operator
    // and the version. Merge standalone operator tokens with the next
    // token before parsing.
    let tokens: Vec<&str> = input.split_whitespace().collect();
    let mut merged: Vec<String> = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        let t = tokens[i];
        // Check if this token is a bare operator (no digits following)
        if (t == ">=" || t == "<=" || t == ">" || t == "<" || t == "=" || t == "~" || t == "^")
            && i + 1 < tokens.len()
        {
            merged.push(format!("{}{}", t, tokens[i + 1]));
            i += 2;
        } else {
            merged.push(t.to_string());
            i += 1;
        }
    }

    let mut comparators = Vec::new();
    for part in &merged {
        comparators.push(parse_comparator(part)?);
    }

    if comparators.is_empty() {
        return Err("Empty comparator set".to_string());
    }

    Ok(comparators)
}

fn parse_partial_version(input: &str) -> Result<(u64, Option<u64>, Option<u64>), String> {
    let input = input.trim().trim_start_matches('v');
    let parts: Vec<&str> = input.split('.').collect();
    let major = parts[0]
        .parse::<u64>()
        .map_err(|_| format!("Invalid version part: '{}'", parts[0]))?;
    let minor = if parts.len() > 1 && parts[1] != "x" && parts[1] != "X" && parts[1] != "*" {
        Some(
            parts[1]
                .parse::<u64>()
                .map_err(|_| format!("Invalid version part: '{}'", parts[1]))?,
        )
    } else {
        None
    };
    let patch = if parts.len() > 2 && parts[2] != "x" && parts[2] != "X" && parts[2] != "*" {
        // Handle prerelease in patch: "3-alpha" → patch=3
        let p = parts[2].split('-').next().unwrap();
        Some(
            p.parse::<u64>()
                .map_err(|_| format!("Invalid version part: '{}'", p))?,
        )
    } else {
        None
    };
    Ok((major, minor, patch))
}

fn parse_comparator(input: &str) -> Result<Comparator, String> {
    let input = input.trim();

    // Detect operator
    let (op, rest) = if let Some(rest) = input.strip_prefix(">=") {
        (Op::Gte, rest)
    } else if let Some(rest) = input.strip_prefix("<=") {
        (Op::Lte, rest)
    } else if let Some(rest) = input.strip_prefix('>') {
        (Op::Gt, rest)
    } else if let Some(rest) = input.strip_prefix('<') {
        (Op::Lt, rest)
    } else if let Some(rest) = input.strip_prefix('~') {
        (Op::Tilde, rest)
    } else if let Some(rest) = input.strip_prefix('^') {
        (Op::Caret, rest)
    } else if let Some(rest) = input.strip_prefix('=') {
        (Op::Exact, rest)
    } else {
        // No operator: "1.2.3" is treated as ^1.2.3 for npm compatibility
        // unless it's a full exact version
        let rest = input;
        let (major, minor, patch) = parse_partial_version(rest)?;
        if minor.is_some() && patch.is_some() {
            // Bare "1.2.3" in npm means exactly that version when alone,
            // but typically ranges use ^ implicitly only in package.json.
            // In range strings, bare version means exact.
            return Ok(Comparator {
                op: Op::Exact,
                major,
                minor,
                patch,
                prerelease: parse_prerelease(rest),
            });
        }
        // Partial version without op: "1.2" means >=1.2.0 <1.3.0 (like ~)
        // "1" means >=1.0.0 <2.0.0
        if minor.is_none() {
            // "1" → >=1.0.0 <2.0.0
            return Ok(Comparator {
                op: Op::Caret,
                major,
                minor: None,
                patch: None,
                prerelease: vec![],
            });
        }
        // "1.2" → >=1.2.0 <1.3.0
        return Ok(Comparator {
            op: Op::Tilde,
            major,
            minor,
            patch: None,
            prerelease: vec![],
        });
    };

    let rest = rest.trim();
    let (major, minor, patch) = parse_partial_version(rest)?;

    Ok(Comparator {
        op,
        major,
        minor,
        patch,
        prerelease: parse_prerelease(rest),
    })
}

fn parse_prerelease(input: &str) -> Vec<PreReleasePart> {
    if let Some(idx) = input.find('-') {
        let pre = &input[idx + 1..];
        // Strip build metadata
        let pre = pre.split('+').next().unwrap_or(pre);
        pre.split('.')
            .map(|p| {
                if let Ok(n) = p.parse::<u64>() {
                    PreReleasePart::Num(n)
                } else {
                    PreReleasePart::Str(p.to_string())
                }
            })
            .collect()
    } else {
        vec![]
    }
}

#[cfg(test)]
mod tests {
    // P13c locks: prerelease exclusion (node-semver semantics).
    #[test]
    fn prerelease_does_not_satisfy_plain_range() {
        let r: super::Range = ">=5 <8".parse().unwrap();
        assert!(
            !r.matches(&"8.0.0-beta.18".parse().unwrap()),
            "beta of an excluded major must not match"
        );
        assert!(
            !r.matches(&"7.0.0-rc.1".parse().unwrap()),
            "prerelease must not match a range naming none"
        );
        assert!(r.matches(&"7.3.6".parse().unwrap()));
        assert!(r.matches(&"6.4.3".parse().unwrap()));
    }

    #[test]
    fn prerelease_matches_when_range_names_same_tuple() {
        let r: super::Range = "^1.0.0-rc.1".parse().unwrap();
        assert!(
            r.matches(&"1.0.0-rc.8".parse().unwrap()),
            "same-tuple prerelease allowance"
        );
        let r2: super::Range = "*".parse().unwrap();
        assert!(
            !r2.matches(&"2.0.0-beta.1".parse().unwrap()),
            "star must not match prereleases"
        );
    }

    use super::*;

    #[test]
    fn test_parse_version() {
        let v: Version = "1.2.3".parse().unwrap();
        assert_eq!(v.major, 1);
        assert_eq!(v.minor, 2);
        assert_eq!(v.patch, 3);
        assert!(v.prerelease.is_empty());
    }

    #[test]
    fn test_parse_version_prerelease() {
        let v: Version = "1.0.0-alpha.1".parse().unwrap();
        assert_eq!(v.major, 1);
        assert_eq!(
            v.prerelease,
            vec![PreReleasePart::Str("alpha".into()), PreReleasePart::Num(1)]
        );
    }

    #[test]
    fn test_parse_version_build() {
        let v: Version = "1.0.0+build.123".parse().unwrap();
        assert_eq!(v.build, vec!["build", "123"]);
    }

    #[test]
    fn test_version_ordering() {
        let v1: Version = "1.0.0".parse().unwrap();
        let v2: Version = "1.0.1".parse().unwrap();
        let v3: Version = "1.1.0".parse().unwrap();
        let v4: Version = "2.0.0".parse().unwrap();
        assert!(v1 < v2);
        assert!(v2 < v3);
        assert!(v3 < v4);
    }

    #[test]
    fn test_prerelease_ordering() {
        let v1: Version = "1.0.0-alpha".parse().unwrap();
        let v2: Version = "1.0.0-beta".parse().unwrap();
        let v3: Version = "1.0.0".parse().unwrap();
        assert!(v1 < v2);
        assert!(v2 < v3); // prerelease < release
    }

    #[test]
    fn test_caret_range() {
        let r: Range = "^1.2.3".parse().unwrap();
        assert!(r.matches(&"1.2.3".parse().unwrap()));
        assert!(r.matches(&"1.9.9".parse().unwrap()));
        assert!(!r.matches(&"2.0.0".parse().unwrap()));
        assert!(!r.matches(&"1.2.2".parse().unwrap()));
    }

    #[test]
    fn test_caret_zero() {
        let r: Range = "^0.2.3".parse().unwrap();
        assert!(r.matches(&"0.2.3".parse().unwrap()));
        assert!(r.matches(&"0.2.9".parse().unwrap()));
        assert!(!r.matches(&"0.3.0".parse().unwrap()));
    }

    #[test]
    fn test_tilde_range() {
        let r: Range = "~1.2.3".parse().unwrap();
        assert!(r.matches(&"1.2.3".parse().unwrap()));
        assert!(r.matches(&"1.2.9".parse().unwrap()));
        assert!(!r.matches(&"1.3.0".parse().unwrap()));
    }

    #[test]
    fn test_gte_range() {
        let r: Range = ">=1.0.0".parse().unwrap();
        assert!(r.matches(&"1.0.0".parse().unwrap()));
        assert!(r.matches(&"2.0.0".parse().unwrap()));
        assert!(!r.matches(&"0.9.9".parse().unwrap()));
    }

    #[test]
    fn test_or_range() {
        let r: Range = "^1.0.0 || ^2.0.0".parse().unwrap();
        assert!(r.matches(&"1.5.0".parse().unwrap()));
        assert!(r.matches(&"2.5.0".parse().unwrap()));
        assert!(!r.matches(&"3.0.0".parse().unwrap()));
    }

    #[test]
    fn test_hyphen_range() {
        let r: Range = "1.0.0 - 2.0.0".parse().unwrap();
        assert!(r.matches(&"1.0.0".parse().unwrap()));
        assert!(r.matches(&"1.5.0".parse().unwrap()));
        assert!(r.matches(&"2.0.0".parse().unwrap()));
        assert!(!r.matches(&"2.0.1".parse().unwrap()));
    }

    #[test]
    fn test_wildcard_range() {
        let r: Range = "*".parse().unwrap();
        assert!(r.matches(&"0.0.1".parse().unwrap()));
        assert!(r.matches(&"99.99.99".parse().unwrap()));
    }

    #[test]
    fn test_max_satisfying() {
        let r: Range = "^1.0.0".parse().unwrap();
        let versions: Vec<Version> = vec![
            "0.9.0".parse().unwrap(),
            "1.0.0".parse().unwrap(),
            "1.2.0".parse().unwrap(),
            "1.5.0".parse().unwrap(),
            "2.0.0".parse().unwrap(),
        ];
        let max = r.max_satisfying(&versions).unwrap();
        assert_eq!(max.to_string(), "1.5.0");
    }

    #[test]
    fn test_combined_range() {
        let r: Range = ">=1.0.0 <2.0.0".parse().unwrap();
        assert!(r.matches(&"1.0.0".parse().unwrap()));
        assert!(r.matches(&"1.9.9".parse().unwrap()));
        assert!(!r.matches(&"2.0.0".parse().unwrap()));
        assert!(!r.matches(&"0.9.9".parse().unwrap()));
    }

    #[test]
    fn test_version_display() {
        let v: Version = "1.2.3-beta.1+build.456".parse().unwrap();
        assert_eq!(v.to_string(), "1.2.3-beta.1+build.456");
    }
}
