package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/yunsur/douyin-mcp/douyin"
)

var roomPattern = regexp.MustCompile(`^(?:[0-9]{1,32}|[A-Za-z0-9_.]{1,16})$`)
var idPattern = regexp.MustCompile(`^[1-9][0-9]{0,24}$`)

const invalidRequest = "采集请求无效"
const protocolVersion = 1

type command struct {
	ID         int    `json:"id"`
	Action     string `json:"action"`
	Room       string `json:"room"`
	EntryID    string `json:"entryId"`
	Generation uint64 `json:"generation"`
	Cookie     string `json:"cookie"`
	LiveID     string `json:"liveId"`
	ChannelID  string `json:"channelId"`
	AnchorID   string `json:"anchorId"`
}

type event struct {
	Kind       string          `json:"kind"`
	Protocol   int             `json:"protocol,omitempty"`
	ID         int             `json:"id,omitempty"`
	Room       string          `json:"room,omitempty"`
	Generation uint64          `json:"generation,omitempty"`
	Method     string          `json:"method,omitempty"`
	Payload    []byte          `json:"payload,omitempty"`
	Connected  *bool           `json:"connected,omitempty"`
	Data       json.RawMessage `json:"data,omitempty"`
	Error      string          `json:"error,omitempty"`
	Date       string          `json:"date,omitempty"`
	Age        string          `json:"age,omitempty"`
}

type room struct {
	ctx          context.Context
	cancel       context.CancelFunc
	client       *douyin.Client
	operation    chan struct{}
	msToken      string
	refreshAfter time.Time
	started      bool
}

type session struct {
	ctx       context.Context
	cancel    context.CancelFunc
	cookie    string
	transport douyin.Transport
	rooms     map[string]*room
}

type worker struct {
	ctx      context.Context
	mu       sync.Mutex // Session, listeners and ordered publication.
	output   *json.Encoder
	current  *session
	requests chan struct{}
	jobs     sync.WaitGroup
}

func main() {
	// Prevent upstream debug tracing from persisting signed request URLs.
	_ = os.Unsetenv("DOUYIN_DEBUG_REQUESTS")
	run(os.Stdin, os.Stdout)
}

func run(input io.Reader, output io.Writer) {
	ctx, cancel := context.WithCancel(context.Background())
	w := worker{ctx: ctx, output: json.NewEncoder(output), requests: make(chan struct{}, 12)}
	w.emit(event{Kind: "ready", Protocol: protocolVersion})
	scanner := bufio.NewScanner(input)
	scanner.Buffer(make([]byte, 16<<10), 128<<10)
	for scanner.Scan() {
		var cmd command
		if json.Unmarshal(scanner.Bytes(), &cmd) == nil && cmd.ID > 0 {
			w.handle(cmd)
		}
	}
	cancel()
	w.jobs.Wait()
}

func (w *worker) emit(value event) {
	w.mu.Lock()
	defer w.mu.Unlock()
	_ = w.output.Encode(value)
}

func (w *worker) result(id int, message string) {
	w.emit(event{Kind: "result", ID: id, Error: message})
}

func (w *worker) handle(cmd command) {
	if cmd.Action == "configure" {
		w.configure(cmd)
		return
	}
	if !validRoomName(cmd.Room) || cmd.EntryID != "" && !validRoomName(cmd.EntryID) {
		w.result(cmd.ID, invalidRequest)
		return
	}
	if cmd.Action == "start" && (!idPattern.MatchString(cmd.LiveID) || !idPattern.MatchString(cmd.AnchorID) || cmd.Generation == 0) {
		w.result(cmd.ID, invalidRequest)
		return
	}
	if cmd.Action == "roster" && (!idPattern.MatchString(cmd.LiveID) || !idPattern.MatchString(cmd.ChannelID) ||
		cmd.AnchorID != "" && !idPattern.MatchString(cmd.AnchorID)) {
		w.result(cmd.ID, invalidRequest)
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	current := w.current
	if current == nil {
		_ = w.output.Encode(event{Kind: "result", ID: cmd.ID, Error: "采集会话尚未配置"})
		return
	}
	if cmd.Action == "stop" {
		if previous := current.rooms[cmd.Room]; previous != nil {
			previous.cancel()
			delete(current.rooms, cmd.Room)
		}
		_ = w.output.Encode(event{Kind: "result", ID: cmd.ID})
		return
	}
	probe := cmd.Action == "verify"
	if cmd.Action != "start" && cmd.Action != "profile" && cmd.Action != "roster" && !probe {
		_ = w.output.Encode(event{Kind: "result", ID: cmd.ID, Error: invalidRequest})
		return
	}
	var r *room
	if !probe {
		r = current.rooms[cmd.Room]
	}
	if r == nil {
		client, err := douyin.NewClient(current.cookie, douyin.Options{Transport: current.transport})
		if err != nil {
			_ = w.output.Encode(event{Kind: "result", ID: cmd.ID, Error: "无法创建直播间会话"})
			return
		}
		ctx, cancel := context.WithCancel(current.ctx)
		r = &room{ctx: ctx, cancel: cancel, client: client, operation: make(chan struct{}, 1)}
		if !probe {
			current.rooms[cmd.Room] = r
		}
	}
	if cmd.Action == "start" {
		if !r.started {
			r.started = true
			w.jobs.Go(func() { w.connect(r.ctx, current, r, cmd) })
		}
		_ = w.output.Encode(event{Kind: "result", ID: cmd.ID})
		return
	}
	w.jobs.Go(func() { w.query(current, r, cmd) })
}

func validRoomName(name string) bool {
	return roomPattern.MatchString(name) && name != "." && name != ".."
}

func (cmd command) entry() string {
	if cmd.EntryID != "" {
		return cmd.EntryID
	}
	return cmd.Room
}

func (w *worker) configure(cmd command) {
	if len(cmd.Cookie) > 64<<10 || strings.ContainsAny(cmd.Cookie, "\r\n\x00") {
		w.result(cmd.ID, invalidRequest)
		return
	}
	transport, err := douyin.NewHTTPClient(douyin.ProxyFromEnv())
	if err != nil {
		w.result(cmd.ID, "无法创建采集会话")
		return
	}
	ctx, cancel := context.WithCancel(w.ctx)
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.current != nil {
		w.current.cancel()
	}
	w.current = &session{ctx: ctx, cancel: cancel, transport: transport, cookie: cmd.Cookie, rooms: make(map[string]*room)}
	_ = w.output.Encode(event{Kind: "result", ID: cmd.ID})
}

func take(ctx context.Context, slot chan struct{}) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case slot <- struct{}{}:
		return nil
	}
}

func (w *worker) query(current *session, r *room, cmd command) {
	if cmd.Action == "verify" {
		defer r.cancel()
	}
	ctx, cancel := context.WithTimeout(r.ctx, 12*time.Second)
	defer cancel()
	answer := event{Kind: "result", ID: cmd.ID}
	if err := w.withRoomRequest(ctx, r, func() error {
		response, err := r.snapshot(ctx, cmd)
		if err != nil {
			return err
		}
		answer.Data = json.RawMessage(response.Body)
		answer.Date = response.HeaderGet("date")
		answer.Age = response.HeaderGet("age")
		return nil
	}); err != nil {
		answer.Error = "无法读取直播间数据"
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.current != current || cmd.Action != "verify" && current.rooms[cmd.Room] != r {
		answer = event{Kind: "result", ID: cmd.ID, Error: "采集会话已切换"}
	}
	_ = w.output.Encode(answer)
}

func (w *worker) withRoomRequest(ctx context.Context, r *room, fn func() error) error {
	if err := take(ctx, r.operation); err != nil {
		return err
	}
	defer func() { <-r.operation }()
	if err := take(ctx, w.requests); err != nil {
		return err
	}
	defer func() { <-w.requests }()
	if err := ctx.Err(); err != nil {
		return err
	}
	return fn()
}

func (w *worker) publish(current *session, r *room, value event) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.current == current && current.rooms[value.Room] == r && r.ctx.Err() == nil {
		_ = w.output.Encode(value)
	}
}

func (w *worker) connect(ctx context.Context, current *session, r *room, cmd command) {
	send := func(value event) {
		value.Room = cmd.Room
		value.Generation = cmd.Generation
		w.publish(current, r, value)
	}
	recent := newReplayWindow()
	for delay := time.Second; ctx.Err() == nil; delay = min(delay*2, 30*time.Second) {
		opened := time.Now()
		err := w.listen(ctx, r, cmd, send, recent)
		if ctx.Err() != nil {
			return
		}
		if time.Since(opened) >= time.Minute {
			delay = time.Second
		}
		if err != nil {
			connected := false
			send(event{Kind: "socket", Connected: &connected})
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}
	}
}

func validJSONResponse(response *douyin.Response) error {
	if response.StatusCode != 200 || len(response.Body) > maxPacketSize || !json.Valid(response.Body) {
		return fmt.Errorf("直播数据响应不可用")
	}
	return douyin.CheckRisk(response)
}
