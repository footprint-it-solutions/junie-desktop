use loqui_g2p::{Dialect, G2p, OovFallback};
use serde::{Deserialize, Serialize};
use std::io::{self, BufRead, Write};

#[derive(Deserialize)]
struct Request {
    id: u64,
    text: String,
    #[serde(default)]
    dialect: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Response {
    id: u64,
    phoneme_codepoints: Vec<Vec<u32>>,
    unknown_tokens: Vec<String>,
}

fn push_chunks(destination: &mut Vec<Vec<u32>>, sentence: Vec<u32>) {
    const MAX_CODEPOINTS: usize = 480;
    let start = sentence
        .iter()
        .position(|codepoint| !char::from_u32(*codepoint).is_some_and(char::is_whitespace))
        .unwrap_or(sentence.len());
    let mut remaining = &sentence[start..];
    while remaining.len() > MAX_CODEPOINTS {
        let candidate = &remaining[..MAX_CODEPOINTS];
        let split_at = candidate
            .iter()
            .rposition(|codepoint| char::from_u32(*codepoint).is_some_and(char::is_whitespace))
            .filter(|index| *index > 0)
            .map(|index| index + 1)
            .unwrap_or(MAX_CODEPOINTS);
        destination.push(remaining[..split_at].to_vec());
        remaining = &remaining[split_at..];
    }
    if !remaining.is_empty() {
        destination.push(remaining.to_vec());
    }
}

fn split_phonemes(phonemes: &str) -> Vec<Vec<u32>> {
    let mut sentences = Vec::new();
    let mut current = Vec::new();
    let mut last_boundary = None;

    for character in phonemes.chars() {
        current.push(character as u32);
        if matches!(character, '.' | '!' | '?' | '…') {
            last_boundary = Some(current.len());
        }

        if let Some(boundary) = last_boundary {
            if current.len() == boundary || character.is_whitespace() {
                let sentence: Vec<u32> = current.drain(..boundary).collect();
                if !sentence
                    .iter()
                    .all(|codepoint| char::from_u32(*codepoint).is_some_and(char::is_whitespace))
                {
                    push_chunks(&mut sentences, sentence);
                }
                while current.first().is_some_and(|codepoint| {
                    char::from_u32(*codepoint).is_some_and(char::is_whitespace)
                }) {
                    current.remove(0);
                }
                last_boundary = None;
            }
        }
    }
    if !current.is_empty() {
        push_chunks(&mut sentences, current);
    }
    sentences
}

fn process(request: Request, british: &G2p, american: &G2p) -> Response {
    let g2p = if request.dialect.eq_ignore_ascii_case("us")
        || request.dialect.eq_ignore_ascii_case("american")
    {
        american
    } else {
        british
    };
    let tokens = g2p.tokens(&request.text);
    let unknown_tokens = tokens
        .iter()
        .filter(|token| token.phonemes.is_empty() && token.text.chars().any(char::is_alphanumeric))
        .map(|token| token.text.clone())
        .collect();
    let phonemes = tokens
        .into_iter()
        .map(|token| {
            let mut value = token.phonemes;
            if token.whitespace {
                value.push(' ');
            }
            value
        })
        .collect::<String>();
    Response {
        id: request.id,
        phoneme_codepoints: split_phonemes(&phonemes),
        unknown_tokens,
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let british = G2p::new(Dialect::British, OovFallback::Neural)?;
    let american = G2p::new(Dialect::American, OovFallback::Neural)?;
    let stdin = io::stdin();
    let mut stdout = io::BufWriter::new(io::stdout().lock());

    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let result = std::panic::catch_unwind(|| {
            let request: Request = serde_json::from_str(&line)?;
            Ok::<_, Box<dyn std::error::Error>>(process(request, &british, &american))
        });
        let response = match result {
            Ok(Ok(response)) => serde_json::to_value(response)?,
            Ok(Err(error)) => serde_json::json!({ "error": error.to_string() }),
            Err(_) => serde_json::json!({ "error": "G2P conversion failed." }),
        };
        serde_json::to_writer(&mut stdout, &response)?;
        stdout.write_all(b"\n")?;
        stdout.flush()?;
    }
    Ok(())
}
