// Halogen credits a request's tokens to its counters only when the request
// finishes. The Collector must spread those tokens back over the wall time the
// requests ran, amend the stored Samples and Rollups, and tell live clients the
// amended values. These tests drive the Collector through its public surface:
// `scrape_metrics` and the stored series.

use halogen_dashboard::collector::App;
use serde_json::Value;

/// One Scrape body in the Halogen 0.18.1 shape. Only the lines the Collector
/// reads, so a test states exactly what Halogen reported.
fn scrape(
    busy: f64,
    requests: f64,
    prompt: f64,
    predicted: f64,
    prompt_seconds: f64,
    predicted_seconds: f64,
    prompt_gauge: f64,
    gen_gauge: f64,
) -> String {
    let mut text = String::new();
    for (name, value) in [
        ("halogen:requests_total", requests),
        ("llamacpp:prompt_tokens_total", prompt),
        ("llamacpp:tokens_predicted_total", predicted),
        ("halogen:prompt_tokens_cached_total", 0.0),
        ("halogen:draft_tokens_total", 0.0),
        ("halogen:draft_tokens_accepted_total", 0.0),
        ("halogen:structured_requests_total", 0.0),
        ("llamacpp:prompt_seconds_total", prompt_seconds),
        ("llamacpp:tokens_predicted_seconds_total", predicted_seconds),
        ("halogen:draft_list_tokens_total", 0.0),
        ("halogen:draft_list_misses_total", 0.0),
        ("llamacpp:requests_processing", busy),
        ("llamacpp:requests_deferred", 0.0),
        ("llamacpp:kv_cache_tokens", 0.0),
        ("halogen:kv_pool_positions", 1_048_576.0),
        ("llamacpp:kv_cache_usage_ratio", 0.0),
        ("halogen:kv_pool_reserved_tokens", 0.0),
        ("llamacpp:prompt_tokens_seconds", prompt_gauge),
        ("llamacpp:predicted_tokens_seconds", gen_gauge),
        ("halogen:busy_for_seconds", 0.0),
        ("halogen:kv_pool_waiting_for_room", 0.0),
    ] {
        text.push_str(&format!("{name} {value}\n"));
    }
    text
}

fn idle(app: &App, t: i64) {
    app.scrape_metrics(t, Some(&scrape(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0)))
        .unwrap();
}

/// The raw series of a Collector that only ever saw the Scrapes of one test.
fn series(app: &App, to: i64) -> Value {
    app.series(0, to, Some(1000), to).unwrap()
}

#[test]
fn completion_tokens_are_spread_over_the_run_time_not_credited_at_completion() {
    let app = App::new(":memory:").unwrap();
    idle(&app, 0);
    // One request runs from t=1 s to t=60 s. Halogen credits nothing until it finishes.
    for t in 1..=60 {
        app.scrape_metrics(
            t * 1000,
            Some(&scrape(1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0)),
        )
        .unwrap();
    }
    // t=61 s: the request finishes: 3000 predicted tokens over 60 engine-seconds.
    app.scrape_metrics(
        61_000,
        Some(&scrape(0.0, 1.0, 0.0, 3000.0, 0.0, 60.0, 0.0, 0.0)),
    )
    .unwrap();
    // The Slots stay idle. The estimate decays over the next 30 s.
    for t in 62..=95 {
        app.scrape_metrics(
            t * 1000,
            Some(&scrape(0.0, 1.0, 0.0, 3000.0, 0.0, 60.0, 0.0, 0.0)),
        )
        .unwrap();
    }

    let s = series(&app, 95_000);
    assert_eq!(s["source"], "raw");
    let tp = s["throughput"].as_array().unwrap();
    let speeds = s["gen_speed"].as_array().unwrap();
    // The per-request speed stays the completion ratio: 3000 tokens / 60 engine-seconds.
    assert_eq!(speeds[61], 50.0);
    // While the request runs, the chart shows the estimated rate, not zero. The
    // estimate rises over the rate window: 29 of the 60 spread seconds are inside
    // the window of the Sample at t=30 s.
    assert!(
        (tp[30].as_f64().unwrap() - 48.333_333_333).abs() < 0.01,
        "{}",
        tp[30]
    );
    // At the completion there is no spike: the whole spread window is inside the
    // rate window, so the chart shows the flat estimate, 3000 tokens / 60 s.
    assert!((tp[61].as_f64().unwrap() - 50.0).abs() < 0.01, "{}", tp[61]);
    // After the completion the estimate decays over the rate window.
    assert!(
        (tp[62].as_f64().unwrap() - 48.333_333_333).abs() < 0.01,
        "{}",
        tp[62]
    );
    assert_eq!(tp[91], 0.0);
    assert_eq!(tp[95], 0.0);
    // The first second of the run has no estimate yet.
    assert_eq!(tp[1], 0.0);
}

#[test]
fn several_requests_finishing_in_one_scrape_share_the_wall_time() {
    let app = App::new(":memory:").unwrap();
    idle(&app, 0);
    // Two requests run together from t=1 s to t=30 s.
    for t in 1..=30 {
        app.scrape_metrics(
            t * 1000,
            Some(&scrape(2.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0)),
        )
        .unwrap();
    }
    // t=31 s: both finish. 2000 predicted tokens over 60 engine-seconds (2 x 30 s)
    // and 4000 prompt tokens over 2 engine-seconds of prefill.
    app.scrape_metrics(
        31_000,
        Some(&scrape(0.0, 2.0, 4000.0, 2000.0, 2.0, 60.0, 0.0, 0.0)),
    )
    .unwrap();
    for t in 32..=65 {
        app.scrape_metrics(
            t * 1000,
            Some(&scrape(0.0, 2.0, 4000.0, 2000.0, 2.0, 60.0, 0.0, 0.0)),
        )
        .unwrap();
    }

    let s = series(&app, 65_000);
    let tp = s["throughput"].as_array().unwrap();
    let ppt = s["prefill_throughput"].as_array().unwrap();
    let speeds = s["gen_speed"].as_array().unwrap();
    let ps = s["prefill_speed"].as_array().unwrap();
    // Per-request speeds stay completion ratios.
    assert!((speeds[31].as_f64().unwrap() - 2000.0 / 60.0).abs() < 0.01);
    assert!((ps[31].as_f64().unwrap() - 4000.0 / 2.0).abs() < 0.01);
    // The two requests shared the wall time: 60 engine-seconds / 2 = 30 s of spread.
    // At the completion the whole 30 s window is inside the rate window, so the
    // chart shows the flat estimate 2000 / 30 tokens/s.
    assert!(
        (tp[31].as_f64().unwrap() - 2000.0 / 30.0).abs() < 0.01,
        "{}",
        tp[31]
    );
    // The prefill took 2 engine-seconds over 2 requests: 1 s of spread, one Sample.
    assert_eq!(ppt[30], 0.0);
    assert!(
        (ppt[31].as_f64().unwrap() - 4000.0 / 30.0).abs() < 0.01,
        "{}",
        ppt[31]
    );
    // The estimate decays over the next 30 s: 29 of the 30 spread seconds remain.
    assert!(
        (tp[32].as_f64().unwrap() - (2000.0 / 30.0) * (29.0 / 30.0)).abs() < 0.01,
        "{}",
        tp[32]
    );
    assert_eq!(tp[61], 0.0);
}

#[test]
fn a_restart_bounds_the_spread_to_the_time_after_the_restart() {
    let app = App::new(":memory:").unwrap();
    app.scrape_metrics(
        0,
        Some(&scrape(0.0, 5.0, 0.0, 1000.0, 0.0, 20.0, 0.0, 0.0)),
    )
    .unwrap();
    app.scrape_metrics(
        1000,
        Some(&scrape(0.0, 5.0, 0.0, 1000.0, 0.0, 20.0, 0.0, 0.0)),
    )
    .unwrap();
    // t=2 s: Halogen restarted; the counters went down.
    app.scrape_metrics(
        2000,
        Some(&scrape(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0)),
    )
    .unwrap();
    // t=3 s: two requests finished after the restart: 600 tokens over 12 engine-seconds.
    // The Restart bounds the spread to the 1 s after the Restart; without it the
    // spread would reach back 6 s, before the Restart.
    app.scrape_metrics(
        3000,
        Some(&scrape(0.0, 2.0, 0.0, 600.0, 0.0, 12.0, 0.0, 0.0)),
    )
    .unwrap();
    app.scrape_metrics(
        4000,
        Some(&scrape(0.0, 2.0, 0.0, 600.0, 0.0, 12.0, 0.0, 0.0)),
    )
    .unwrap();

    let s = series(&app, 4000);
    let tp = s["throughput"].as_array().unwrap();
    // The first Scrape has no rate window yet, and the Samples before the Restart
    // keep their real value of 0.
    assert!(tp[0].is_null());
    assert_eq!(tp[1], 0.0);
    // The 600 tokens land inside the 1 s spread window after the Restart, so the
    // Sample at t=3 s shows them over its own rate window.
    assert!(tp[3].as_f64().unwrap() > 0.0, "{}", tp[3]);
}

#[test]
fn an_outage_does_not_stop_a_later_completion_from_being_spread() {
    let app = App::new(":memory:").unwrap();
    // One request runs from t=0 s. At t=41 s and t=42 s an Outage hides Halogen;
    // the request keeps running. At t=81 s it finishes: 4000 tokens over 80
    // engine-seconds.
    for t in 0..=40 {
        app.scrape_metrics(
            t * 1000,
            Some(&scrape(1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0)),
        )
        .unwrap();
    }
    app.scrape_metrics(41_000, None).unwrap();
    app.scrape_metrics(42_000, None).unwrap();
    for t in 43..=80 {
        app.scrape_metrics(
            t * 1000,
            Some(&scrape(1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0)),
        )
        .unwrap();
    }
    app.scrape_metrics(
        81_000,
        Some(&scrape(0.0, 1.0, 0.0, 4000.0, 0.0, 80.0, 0.0, 0.0)),
    )
    .unwrap();
    for t in 82..=115 {
        app.scrape_metrics(
            t * 1000,
            Some(&scrape(0.0, 1.0, 0.0, 4000.0, 0.0, 80.0, 0.0, 0.0)),
        )
        .unwrap();
    }

    let s = series(&app, 115_000);
    let tp = s["throughput"].as_array().unwrap();
    // The Outage stays a gap.
    assert_eq!(s["status"][41], "down");
    assert!(tp[41].is_null());
    // The completion after the Outage is still spread: the whole 30 s rate window
    // is inside the 80 s spread window, so t=81 s shows the flat estimate
    // 4000 / 80 = 50 tokens/s, not the 133 tokens/s completion spike.
    assert!(
        (tp[81].as_f64().unwrap() - 50.0).abs() < 0.01,
        "{}",
        tp[81]
    );
    // The estimate decays over the next 30 s.
    assert!(
        (tp[82].as_f64().unwrap() - 50.0 * (29.0 / 30.0)).abs() < 0.01,
        "{}",
        tp[82]
    );
    assert_eq!(tp[111], 0.0);
}

#[tokio::test]
async fn live_clients_get_the_amended_values_over_sse() {
    let app = App::new(":memory:").unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let router = app.router();
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let mut response = reqwest::get(format!("{url}/api/stream")).await.unwrap();
    // One request runs for 60 s and finishes: 3000 tokens over 60 engine-seconds.
    idle(&app, 0);
    for t in 1..=60 {
        app.scrape_metrics(
            t * 1000,
            Some(&scrape(1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0)),
        )
        .unwrap();
    }
    app.scrape_metrics(
        61_000,
        Some(&scrape(0.0, 1.0, 0.0, 3000.0, 0.0, 60.0, 0.0, 0.0)),
    )
    .unwrap();

    // Read the stream until the 59 amended Samples of the run arrive (t=2 s .. t=60 s;
    // t=1 s changes nothing and t=61 s is the normal sample of the completion).
    let mut text = String::new();
    let result = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        while amended_count(&text) < 59 {
            match response.chunk().await.unwrap() {
                Some(chunk) => text.push_str(&String::from_utf8_lossy(&chunk)),
                None => break,
            }
        }
    })
    .await;
    server.abort();
    assert!(
        result.is_ok(),
        "the stream went quiet before the amendments arrived"
    );
    // Every amendment carries the amended throughput of one past Sample of the run.
    let mut seen_30s = false;
    for block in text.split("\n\n") {
        if !block.contains("event: amend") {
            continue;
        }
        let data = block
            .lines()
            .find_map(|l| l.strip_prefix("data: "))
            .expect("amend event without data");
        let v: Value = serde_json::from_str(data).unwrap();
        if v["t"] == 30_000 {
            seen_30s = true;
            assert!(
                (v["throughput"].as_f64().unwrap() - 48.333_333_333).abs() < 0.01,
                "{}",
                v["throughput"]
            );
            assert_eq!(v["prefill_throughput"], 0.0);
        }
    }
    assert!(seen_30s, "no amendment for t=30000 in the stream");
    assert!(text.contains("event: sample"));
}

fn amended_count(text: &str) -> usize {
    text.matches("event: amend").count()
}