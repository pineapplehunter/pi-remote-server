.PHONY: build assets test

build: assets
	mkdir -p .cache
	go build -o .cache/pi-remote-server .

assets:
	bun build browser/app.ts --target=browser --format=iife --minify --outfile=public/app.js
	bun build styles/input.css --minify --outfile=public/style.css

test: assets
	bun run typecheck
	go test ./...
	bun test
