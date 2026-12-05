package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"testing"
	"time"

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
		{Action: "profile", Room: "ToneTong"},
		{Action: "roster", Room: "ToneTong", LiveID: "9007199254740993", ChannelID: "9007199254740995", AnchorID: "9007199254740997"},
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

func TestWorkerRejectsInvalidCommandsWithoutExposingCookie(t *testing.T) {
	const fixtureCookie = "fixture=sample-value"
	input := fmt.Sprintf(`{"id":1,"action":"configure","cookie":%q}
{"id":2,"action":"start","room":".."}
{"id":3,"action":"roster","room":"ToneTong","liveId":"not-a-number","channelId":"10"}
{"id":4,"action":"stop","room":"ToneTong"}
{"id":5,"action":"configure","cookie":"bad\nvalue"}
`, fixtureCookie)
	var output bytes.Buffer
	run(strings.NewReader(input), &output)
	if strings.Contains(output.String(), fixtureCookie) {
		t.Fatal("Cookie 泄露到输出")
	}
	decoder := json.NewDecoder(&output)
	for i := 0; i <= 5; i++ {
		var got event
		if err := decoder.Decode(&got); err != nil {
			t.Fatal(err)
		}
		if got.ID != i || (i == 0 && got.Kind != "ready") {
			t.Fatalf("事件顺序不正确: %+v", got)
		}
		invalid := i == 2 || i == 3 || i == 5
		if invalid != (got.Error != "") {
			t.Fatalf("命令校验结果错误: %+v", got)
		}
	}
}
