use halogen_dashboard::{collector::App, types::now_ms};

// This uses fixture data and an isolated in-memory collector. It never starts
// the upstream polling tasks or accesses a production metrics endpoint.
#[tokio::test]
async fn labelled_samples_have_one_unlabelled_type_per_metric_family() {
    let app = App::new(":memory:").unwrap();
    let fixture = include_str!("../../../fixtures/halogen-0.18.1/metrics.txt");
    let input = format!(
        "{fixture}\ntest:temperature{{sensor=\"left\"}} 21\ntest:temperature{{sensor=\"right\"}} 22\n"
    );
    app.scrape_metrics(now_ms(), Some(&input)).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/metrics", listener.local_addr().unwrap());
    let router = app.router();
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let response = reqwest::get(url).await.unwrap();
    assert!(response.status().is_success());
    assert!(
        response.headers()["content-type"]
            .to_str()
            .unwrap()
            .contains("version=0.0.4")
    );
    let text = response.text().await.unwrap();
    server.abort();
    let _ = server.await;

    // TYPE takes a bare family name, never a labelled sample key.
    for line in text.lines().filter(|line| line.starts_with("# TYPE ")) {
        let fields: Vec<_> = line.split_whitespace().collect();
        assert_eq!(fields.len(), 4, "malformed TYPE: {line}");
        assert!(
            !fields[2].contains(['{', '}', '=']),
            "labelled TYPE: {line}"
        );
        assert!(
            matches!(fields[3], "gauge" | "counter"),
            "invalid type: {line}"
        );
    }
    assert_eq!(
        text.lines()
            .filter(|l| *l == "# TYPE halogen:build_info gauge")
            .count(),
        1
    );
    assert_eq!(
        text.lines()
            .filter(|l| *l == "# TYPE test:temperature gauge")
            .count(),
        1
    );
    assert!(text.contains("test:temperature{sensor=\"left\"} 21\n"));
    assert!(text.contains("test:temperature{sensor=\"right\"} 22\n"));
    assert!(text.contains("halogen:build_info{version=\"0.18.1\",engine_version=\"0.18.1\",model=\"halogen-v2-abliterated\"} 1\n"));
    assert!(text.contains("# TYPE halogen:requests_total counter\n"));
    assert!(text.contains("# TYPE halogen:cache_bytes gauge\n"));

    if let Ok(path) = std::env::var("EXPORT_TEST_OUTPUT") {
        std::fs::write(path, text).unwrap();
    }
}
