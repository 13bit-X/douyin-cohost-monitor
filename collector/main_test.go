package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	fhttp "github.com/bogdanfinn/fhttp"
	"github.com/yunsur/douyin-mcp/douyin"
)

type snapshotTransport struct {
	*douyin.HTTPClient
	testing  *testing.T
	requests int
}

func (s *snapshotTransport) Get(_ context.Context, address string, headers douyin.Headers, _ string) (*douyin.Response, error) {
	t := s.testing
	s.requests++
	u, err := url.Parse(address)
	if err != nil || u.Scheme != "https" || u.Host != liveHost {
		t.Fatalf("请求地址无效: %s", address)
	}
	query := u.Query()
	if query.Get("a_bogus") == "" {
		t.Fatal("缺少请求签名")
	}
	if expected := liveBase + "/ToneTong"; header(headers, "referer") != expected {
		t.Fatalf("请求来源错误: %s", header(headers, "referer"))
	}
	switch s.requests {
	case 1:
		if u.Path != "/webcast/room/web/enter/" || query.Get("web_rid") != "ToneTong" {
			t.Fatalf("直播间别名没有转发: %s", address)
		}
	case 2:
		if u.Path != "/webcast/linkmic/list/" || query.Get("room_id") != "9007199254740993" ||
			query.Get("channel_id") != "9007199254740995" || query.Get("anchor_id") != "9007199254740997" {
			t.Fatalf("连麦查询的标识有误: %s", u.Path)
		}
	default:
		t.Fatal("发出了意外请求")
	}
	return &douyin.Response{StatusCode: 200, Body: []byte(`{"data":{"data":[{"status":4,"id":9007199254740993}]},"status_code":0}`)}, nil
}

func header(headers douyin.Headers, name string) string {
	value, _ := headers.Get(name)
	return value
}

func TestSnapshotAcceptsAliasAndPreservesRawIDs(t *testing.T) {
	transport := &snapshotTransport{testing: t}
	client, err := douyin.NewClient("fixture=value", douyin.Options{Transport: transport})
	if err != nil {
		t.Fatal(err)
	}
	r := room{client: client, msToken: "fixture-token", refreshAfter: time.Now().Add(time.Minute)}
	for _, input := range []command{
		{Action: "profile", Room: "persisted-key", EntryID: "ToneTong"},
		{Action: "roster", Room: "persisted-key", EntryID: "ToneTong", LiveID: "9007199254740993", ChannelID: "9007199254740995", AnchorID: "9007199254740997"},
	} {
		response, err := r.snapshot(t.Context(), input)
		if err != nil {
			t.Fatal(err)
		}
		encoded, err := json.Marshal(event{Kind: "result", ID: 1, Data: json.RawMessage(response.Body)})
		if err != nil || !bytes.Contains(encoded, []byte(`"id":9007199254740993`)) {
			t.Fatalf("大整数直播间标识变更: %s (%v)", encoded, err)
		}
	}
}

func TestRetryAfterMillis(t *testing.T) {
	now := time.Date(2026, 12, 7, 8, 0, 0, 500000, time.UTC)
	for _, tc := range []struct {
		name  string
		value string
		want  int64
	}{
		{"delta seconds", " 60 ", 60000},
		{"zero", "0", 0},
		{"future date", now.Add(2 * time.Second).Format(http.TimeFormat), 2000},
		{"past date", now.Add(-2 * time.Second).Format(http.TimeFormat), 0},
		{"overflowing seconds", "999999999999999999999", -1},
		{"seconds out of duration range", "9223372037", -1},
		{"date out of duration range", now.AddDate(300, 0, 0).Format(http.TimeFormat), -1},
		{"missing", "", -1},
		{"negative", "-5", -1},
		{"invalid", "5.5", -1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := retryAfterMillis(tc.value, now)
			if tc.want < 0 && got != nil {
				t.Fatalf("retryAfterMillis(%q) = %d, want nil", tc.value, *got)
			}
			if tc.want >= 0 && (got == nil || *got != tc.want) {
				t.Fatalf("retryAfterMillis(%q) incorrect, want %d", tc.value, tc.want)
			}
		})
	}
}

type statusTransport struct {
	*douyin.HTTPClient
	response douyin.Response
}

func (s statusTransport) Get(context.Context, string, douyin.Headers, string) (*douyin.Response, error) {
	return &s.response, nil
}

func TestRosterProbeDoesNotAlterRoomSession(t *testing.T) {
	transport := statusTransport{response: douyin.Response{StatusCode: http.StatusOK, Body: []byte(`{}`),
		Cookies: []*fhttp.Cookie{{Name: "fixture", Value: "candidate"}}}}
	client, err := douyin.NewClient("fixture=original", douyin.Options{Transport: transport})
	if err != nil {
		t.Fatal(err)
	}
	r := room{client: client, msToken: "fixture-token"}
	_, err = r.snapshot(t.Context(), command{Action: "roster_probe", Room: "10001", LiveID: "11", ChannelID: "22"})
	if err != nil || r.msToken != "fixture-token" || !r.refreshAfter.IsZero() || client.Cookie.Get("fixture") != "original" {
		t.Fatalf("speculative request altered the room session: %v", err)
	}
}

func TestWorkerValidatesSnapshotResponse(t *testing.T) {
	for _, tc := range []struct {
		name    string
		status  int
		body    []byte
		failure string
	}{
		{"object", http.StatusOK, []byte(" \t{}\n"), ""},
		{"array", http.StatusOK, []byte("[]"), ""},
		{"scalar", http.StatusOK, []byte("null"), "invalid_json"},
		{"invalid JSON", http.StatusOK, []byte("{"), "invalid_json"},
		{"empty", http.StatusOK, []byte(" \r\n"), "invalid_json"},
		{"oversized", http.StatusOK, make([]byte, maxPacketSize+1), "response_too_large"},
		{"rate limited", http.StatusTooManyRequests, []byte("synthetic response"), "http_status"},
		{"unavailable", http.StatusServiceUnavailable, []byte("{}"), "http_status"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			response := douyin.Response{
				StatusCode: tc.status,
				Header:     map[string][]string{"Retry-After": {"0"}},
				Body:       tc.body,
			}
			client, err := douyin.NewClient("fixture=value", douyin.Options{Transport: statusTransport{response: response}})
			if err != nil {
				t.Fatal(err)
			}
			r := &room{ctx: t.Context(), client: client, operation: make(chan struct{}, 1), refreshAfter: time.Now().Add(time.Minute)}
			current := &session{rooms: map[string]*room{"10001": r}}
			var output bytes.Buffer
			w := worker{output: json.NewEncoder(&output), current: current, requests: make(chan struct{}, 1)}
			w.query(current, r, command{ID: 1, Action: "profile", Room: "10001"})
			var got event
			if err := json.Unmarshal(output.Bytes(), &got); err != nil {
				t.Fatal(err)
			}
			if tc.failure == "" {
				if got.Error != "" || got.Failure != "" || !json.Valid(got.Data) || got.RetryAfterMS != nil {
					t.Fatalf("unexpected successful result: %s", output.String())
				}
				return
			}
			if got.Error == "" || len(got.Data) != 0 || got.HTTPStatus != tc.status || got.Failure != tc.failure {
				t.Fatalf("unexpected result: %s", output.String())
			}
			if tc.status == http.StatusTooManyRequests && (got.RetryAfterMS == nil || *got.RetryAfterMS != 0) ||
				tc.status != http.StatusTooManyRequests && got.RetryAfterMS != nil {
				t.Fatalf("unexpected retryAfterMs: %s", output.String())
			}
		})
	}
}

type rosterPriorityTransport struct {
	*douyin.HTTPClient
	probeStarted chan struct{}
}

func (s rosterPriorityTransport) Get(ctx context.Context, address string, _ douyin.Headers, _ string) (*douyin.Response, error) {
	if strings.HasPrefix(address, liveBase+"/webcast/linkmic/list/") {
		close(s.probeStarted)
		<-ctx.Done()
		return nil, ctx.Err()
	}
	return &douyin.Response{StatusCode: http.StatusOK, Body: []byte(`{}`)}, nil
}

func TestWorkerRosterProbeYieldsToAuthoritativeQuery(t *testing.T) {
	transport := rosterPriorityTransport{probeStarted: make(chan struct{})}
	client, err := douyin.NewClient("fixture=value", douyin.Options{Transport: transport})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	r := &room{ctx: ctx, client: client, operation: make(chan struct{}, 1), started: true,
		refreshAfter: time.Now().Add(time.Minute)}
	current := &session{rooms: map[string]*room{"10001": r}}
	var output bytes.Buffer
	w := worker{output: json.NewEncoder(&output), current: current, requests: make(chan struct{}, 4)}
	probe := command{ID: 1, Action: "roster_probe", Room: "10001", LiveID: "11", ChannelID: "22", AnchorID: "33"}
	// A busy room skips speculative work immediately instead of queueing it.
	r.operation <- struct{}{}
	w.handle(probe)
	<-r.operation
	warmUntil := r.refreshAfter
	r.refreshAfter = time.Time{}
	probe.ID = 2
	w.handle(probe)
	r.refreshAfter = warmUntil
	probe.ID = 3
	w.handle(probe)
	select {
	case <-transport.probeStarted:
	case <-time.After(time.Second):
		t.Fatal("roster probe did not start")
	}
	w.handle(command{ID: 4, Action: "profile", Room: "10001"})
	w.jobs.Wait()
	results := make(map[int]event)
	decoder := json.NewDecoder(&output)
	for range 4 {
		var result event
		if err := decoder.Decode(&result); err != nil {
			t.Fatal(err)
		}
		results[result.ID] = result
	}
	if results[1].Failure != "request_canceled" || results[2].Failure != "request_canceled" ||
		results[3].Failure != "request_canceled" || results[4].Error != "" || string(results[4].Data) != `{}` {
		t.Fatalf("unexpected requests: %+v", results)
	}
}

type handshakeTransport struct {
	*douyin.HTTPClient
	testing *testing.T
	page    string
}

func (s *handshakeTransport) Get(_ context.Context, address string, _ douyin.Headers, _ string) (*douyin.Response, error) {
	if address != liveBase+"/NewEntry" {
		s.testing.Fatalf("身份尚未核实便发出请求: %s", address)
	}
	return &douyin.Response{StatusCode: 200, Body: []byte(s.page)}, nil
}

func TestListenRejectsUnverifiedTargetBeforeOpeningSocket(t *testing.T) {
	for _, tc := range []struct{ name, roomID, anchorID string }{
		{"直播场次变化", "1003", "11"},
		{"房主变化", "1002", "12"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			page := fmt.Sprintf(`{\"roomId\":\"%s\",\"user_unique_id\":\"24\",\"anchor\":{\"id_str\":\"%s\"}}`, tc.roomID, tc.anchorID)
			transport := &handshakeTransport{testing: t, page: page}
			client, err := douyin.NewClient("fixture=value", douyin.Options{Transport: transport})
			if err != nil {
				t.Fatal(err)
			}
			r := &room{client: client, operation: make(chan struct{}, 1)}
			w := &worker{requests: make(chan struct{}, 1)}
			cmd := command{Room: "OldEntry", EntryID: "NewEntry", LiveID: "1002", AnchorID: "11"}
			if err := w.listen(t.Context(), r, cmd, func(event) { t.Error("身份尚未核实便发布事件") }, newReplayWindow()); err == nil || err.Error() != "live stream identity changed" {
				t.Fatalf("未拒绝不符的直播身份: %v", err)
			}
		})
	}
}

func TestWorkerRejectsInvalidCommandsWithoutExposingCookie(t *testing.T) {
	const fixtureCookie = "fixture=sample-value"
	input := fmt.Sprintf(`{"id":1,"action":"configure","cookie":%q}
{"id":2,"action":"start","room":".."}
{"id":3,"action":"roster","room":"ToneTong","liveId":"not-a-number","channelId":"10"}
{"id":4,"action":"stop","room":"ToneTong"}
{"id":5,"action":"configure","cookie":"bad\nvalue"}
{"id":6,"action":"start","room":"ToneTong","entryId":"invalid/path","liveId":"10","anchorId":"11","generation":1}
{"id":7,"action":"start","room":"ToneTong","entryId":"Different"}
`, fixtureCookie)
	var output bytes.Buffer
	run(strings.NewReader(input), &output)
	if strings.Contains(output.String(), fixtureCookie) {
		t.Fatal("Cookie 泄露到输出")
	}
	decoder := json.NewDecoder(&output)
	for i := 0; i <= 7; i++ {
		var got event
		if err := decoder.Decode(&got); err != nil {
			t.Fatal(err)
		}
		if got.ID != i || (i == 0 && got.Kind != "ready") {
			t.Fatalf("事件顺序不正确: %+v", got)
		}
		invalid := i == 2 || i == 3 || i >= 5
		if invalid != (got.Error != "") {
			t.Fatalf("命令校验结果错误: %+v", got)
		}
	}
}
