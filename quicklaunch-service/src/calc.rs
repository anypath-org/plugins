//! Small sums typed into the search box.

struct Reader<'a> {
    rest: std::iter::Peekable<std::str::Chars<'a>>,
    /// At least one operation makes it a sum; a number alone is a search.
    worked: bool,
    depth: u8,
}

/// The result, ready to show; None when `text` is not a sum.
pub fn calc(text: &str) -> Option<String> {
    let plain: String = text
        .chars()
        .filter(|c| !c.is_whitespace())
        .map(|c| match c {
            '×' | '＊' => '*',
            '÷' | '／' => '/',
            '（' => '(',
            '）' => ')',
            '＋' => '+',
            '－' | '−' => '-',
            '。' => '.',
            c => c,
        })
        .collect();
    let plain = plain.strip_suffix('=').unwrap_or(&plain);
    if plain.len() > 200 {
        return None;
    }
    let mut r = Reader { rest: plain.chars().peekable(), worked: false, depth: 0 };
    let v = r.sum()?;
    (r.rest.next().is_none() && r.worked && v.is_finite()).then(|| show(v))
}

/// Without the noise of binary fractions: 0.1 + 0.2 is 0.3.
fn show(v: f64) -> String {
    if v == 0.0 {
        return "0".into();
    }
    let digits = 12 - 1 - v.abs().log10().floor() as i32;
    if !(-4..=20).contains(&digits) {
        return format!("{v:e}");
    }
    let s = format!("{:.*}", digits.max(0) as usize, v);
    if s.contains('.') { s.trim_end_matches('0').trim_end_matches('.').into() } else { s }
}

impl Reader<'_> {
    fn take(&mut self, c: char) -> bool {
        self.rest.next_if_eq(&c).is_some()
    }
    fn sum(&mut self) -> Option<f64> {
        let mut v = self.product()?;
        loop {
            if self.take('+') {
                v += self.product()?;
            } else if self.take('-') {
                v -= self.product()?;
            } else {
                return Some(v);
            }
            self.worked = true;
        }
    }
    fn product(&mut self) -> Option<f64> {
        let mut v = self.signed()?;
        loop {
            if self.take('*') {
                v *= self.signed()?;
            } else if self.take('/') {
                v /= self.signed()?;
            } else if self.take('%') {
                v %= self.signed()?;
            } else {
                return Some(v);
            }
            self.worked = true;
        }
    }
    fn signed(&mut self) -> Option<f64> {
        self.depth += 1;
        let v = if self.depth > 100 {
            None
        } else if self.take('-') {
            self.signed().map(|v| -v)
        } else {
            self.power()
        };
        self.depth -= 1;
        v
    }
    fn power(&mut self) -> Option<f64> {
        let v = self.atom()?;
        if !self.take('^') {
            return Some(v);
        }
        self.worked = true;
        Some(v.powf(self.signed()?))
    }
    fn atom(&mut self) -> Option<f64> {
        if self.take('(') {
            let v = self.sum()?;
            return self.take(')').then_some(v);
        }
        let mut s = String::new();
        while let Some(c) = self.rest.next_if(|c| c.is_ascii_digit() || *c == '.') {
            s.push(c);
        }
        s.parse().ok()
    }
}

#[cfg(test)]
mod tests {
    use super::calc;

    #[test]
    fn sums() {
        for (text, want) in [
            ("128*0.85", "108.8"),
            ("0.1+0.2", "0.3"),
            ("1 + 2 * 3 =", "7"),
            ("(1+2)*3", "9"),
            ("（1＋2）×3", "9"),
            ("-2^2", "-4"),
            ("2^-1", "0.5"),
            ("2^3^2", "512"),
            ("10%4", "2"),
            ("1/3", "0.333333333333"),
            ("5-5", "0"),
            ("99999*99999", "9999800001"),
            ("1000000*3", "3000000"),
        ] {
            assert_eq!(calc(text).as_deref(), Some(want), "{text}");
        }
    }

    #[test]
    fn not_sums() {
        for text in ["", "7", "-7", "7zip", "1+", "(1+2", "1/0", "c++", "1..2+1", "2024-", "."] {
            assert_eq!(calc(text), None, "{text}");
        }
        assert_eq!(calc(&"(".repeat(150)), None);
        assert_eq!(calc(&format!("{}1", "-".repeat(150))), None);
    }
}
