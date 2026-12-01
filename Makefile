WORKER_PORT ?= 8788

.PHONY: run build run-mac deploy

frontend/node_modules: frontend/package-lock.json
	cd frontend && npm ci
	touch $@

worker/node_modules: worker/package-lock.json
	cd worker && npm ci
	touch $@

run: frontend/node_modules worker/node_modules
	@(cd worker && exec ./node_modules/.bin/wrangler dev --port $(WORKER_PORT)) & \
	WPID=$$!; \
	trap 'kill $$WPID 2>/dev/null; wait $$WPID 2>/dev/null' EXIT INT TERM; \
	cd frontend && npm run dev

build: frontend/node_modules
	rm -rf frontend/src/wasm frontend/src/enhancer
	cd frontend/wasm-signal && wasm-pack build --target web --out-dir ../src/wasm
	cd frontend/wasm-audio && cargo build --release --target wasm32-unknown-unknown
	mkdir -p frontend/src/enhancer
	cp frontend/wasm-audio/target/wasm32-unknown-unknown/release/wasm_audio.wasm frontend/src/enhancer/voice.wasm
	cd frontend && npm run build
	rm -rf docs
	cp -r frontend/dist docs
	touch docs/.nojekyll

run-mac:
	$(MAKE) -C desktop run-mac

deploy: build worker/node_modules
	cd worker && npx wrangler deploy
	git checkout main
	git add -A
	git commit -m "$$(copilot -sp 'Analyze the staged git changes and generate a concise commit message. Output ONLY the commit message. Do not execute any commands. Do not include quotes, markdown, explanation, or bullet points.')"
	git push origin main
